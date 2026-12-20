import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { telnyx, TelnyxError, type TelnyxRecording } from '../src/server/lib/telnyx';
import { ACTIVE, CallError, type CallRow } from '../src/server/services/calls';
import { getCallRecordings, recordingUrl } from '../src/server/services/recordings';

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

