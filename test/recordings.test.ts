import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { telnyx, TelnyxError, type TelnyxRecording } from '../src/server/lib/telnyx';
import { ACTIVE, CallError, type CallRow } from '../src/server/services/calls';
import { getCallRecordings, linkedAudio, linkedRecordings, recordingUrl } from '../src/server/services/recordings';

const accountId = 'account_owner';
const callId = 'call_finished';
const controlId = 'v3:test/control+id=';

function environment(overrides: Partial<CallRow> = {}, mapping: { saved?: string; writes?: unknown[][] } = {}): Env {
  const row = { id: callId, account_id: accountId, status: 'completed', telnyx_call_control_id: controlId, ...overrides };
  return {
    TELNYX_API_KEY: 'test_api_key',
    TELNYX_CONNECTION_ID: 'test_connection',
    DB: {
      prepare(sql: string) {
        if (sql.startsWith('SELECT call_leg_id FROM call_provider_legs')) {
          return {
            bind(id: string) {
              assert.equal(id, row.telnyx_call_control_id);
              return { async first() { return mapping.saved ? { call_leg_id: mapping.saved } : null; } };
            },
          };
        }
        if (sql.startsWith('INSERT OR IGNORE INTO call_provider_legs')) {
          assert.match(sql, /\(call_control_id, call_leg_id\) VALUES \(\?, \?\)/);
          return {
            bind(...values: unknown[]) {
              return {
                async run() {
                  mapping.writes?.push(values);
                  mapping.saved ??= String(values[1]);
                  return { success: true };
                },
              };
            },
          };
        }
        assert.match(sql, /^SELECT \* FROM calls WHERE id = \? AND account_id = \?$/);
        return {
          bind(id: string, owner: string) {
            return { async first() { return id === row.id && owner === row.account_id ? row : null; } };
          },
        };
      },
    },
  } as unknown as Env;
}

function neverFetch(t: TestContext) {
  return t.mock.method(globalThis, 'fetch', async () => {
    assert.fail('this request must not access the provider');
  });
}

test('another account cannot retrieve a call or contact the provider', async (t) => {
  const fetch = neverFetch(t);
  await assert.rejects(getCallRecordings(environment(), 'account_other', callId), (error) => error instanceof CallError && error.status === 404);
  await assert.rejects(recordingUrl(environment(), 'account_other', callId, 'recording_one', 'mp3'), (error) => error instanceof CallError && error.status === 404);
  assert.equal(fetch.mock.callCount(), 0);
});

test('a recording link plays only its own recording, and only until it expires', async (t) => {
  const env = environment({}, { saved: 'leg_one' });
  Object.assign(env, { BETTER_AUTH_SECRET: 'test_secret' });
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = ((sql: string) => sql === 'SELECT * FROM calls WHERE id = ?'
    ? { bind: (id: string) => ({ first: async () => (id === callId ? { id: callId, account_id: accountId } : null) }) }
    : prepare(sql)) as typeof env.DB.prepare;
  const storage = 'https://storage.test/one.mp3?X-Amz-Signature=abc';
  const record = { id: 'recording_one', call_leg_id: 'leg_one', call_control_id: controlId, status: 'completed', download_urls: { mp3: storage } };
  const fetch = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) =>
    String(input instanceof Request ? input.url : input) === storage ? new Response('audio') : Response.json({ data: [record], meta: { total_pages: 1 } }));

  const { recordings } = await linkedRecordings(env, 'https://call4.test', accountId, callId);
  const url = recordings[0].download_urls.mp3!;
  const [, expires, signature] = /^https:\/\/call4\.test\/recordings\/call_finished\/recording_one\/([0-9a-z]+)-([0-9a-f]{32})\.mp3$/.exec(url)!;
  const link = { callId, recordingId: 'recording_one', expires, signature, format: 'mp3' as const };
  assert.equal(await (await linkedAudio(env, link))!.text(), 'audio');

  const before = fetch.mock.callCount();
  const later = (parseInt(expires, 36) + 1).toString(36);
  for (const altered of [{ recordingId: 'recording_two' }, { callId: 'call_other' }, { format: 'wav' as const }, { expires: later }, { signature: signature.slice(1) }, { signature: '0'.repeat(32) }]) {
    assert.equal(await linkedAudio(env, { ...link, ...altered }), null);
  }
  t.mock.timers.enable({ apis: ['Date'], now: parseInt(expires, 36) + 1 });
  assert.equal(await linkedAudio(env, link), null);
  assert.equal(fetch.mock.callCount(), before);
});
