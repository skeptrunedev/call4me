import assert from 'node:assert/strict';
import test from 'node:test';
import type { Account } from '../src/server/services/accounts';
import { callView } from '../src/server/services/call-ops';
import { LIMITS, type CallRow } from '../src/server/services/calls';
import { callPrice, placeCall } from '../src/server/services/dialer';
import { zdrPrice } from '../src/server/lib/rates';
import { placeCallInput, x402CallInput } from '../src/server/lib/call-schema';
import { telnyx } from '../src/server/lib/telnyx';
import { DELETED, DELETED_ON_REQUEST, purgeZdrCalls, RETRY_FIRST_MS, retryDelayMs, ZDR_KEEP_MS } from '../src/server/services/zdr';
import { d1 } from './sqlite-d1';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A zero data retention account (Alice) and a normal one (Bob), one call each, ended two hours ago. */
async function setup() {
  const db = d1();
  await db.prepare(`UPDATE accounts SET zdr = 1 WHERE id = 'acct_alice'`).run();
  const ended = Date.now() - 2 * ZDR_KEEP_MS;
  await db.prepare(
    `INSERT INTO calls (id, account_id, direction, to_number, business, goal, brief, status, telnyx_call_control_id, hold_cents, answered_at, ended_at, transcript, outcome, created_at, zdr)
     VALUES ('call_zdr', 'acct_alice', 'outbound', '+14155550123', 'Rosa', 'Ask their hours', '{"on_behalf_of":"Sam"}', 'completed', 'v3:zdr', 200, ?, ?, ?, ?, ?, 1)`,
  )
    .bind(ended - 60_000, ended, JSON.stringify([{ role: 'caller', text: 'What are your hours?' }]), JSON.stringify({ result: 'done', summary: 'They open at nine.' }), ended - 120_000)
    .run();
  await db.prepare(
    `INSERT INTO calls (id, account_id, direction, to_number, business, goal, brief, status, telnyx_call_control_id, hold_cents, ended_at, transcript, created_at)
     VALUES ('call_kept', 'acct_bob', 'outbound', '+14155550124', 'Kaiser', 'Book a visit', '{}', 'completed', 'v3:kept', 100, ?, ?, ?)`,
  )
    .bind(ended, JSON.stringify([{ role: 'caller', text: 'An appointment please' }]), ended - 120_000)
    .run();
  await db.prepare(`INSERT INTO call_questions (id, call_id, question, answer, asked_at) VALUES ('q1', 'call_zdr', 'Which day?', 'Friday', ?)`).bind(ended - 30_000).run();
  await db.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES ('l1', 'acct_alice', 200, 'call', 'call:call_zdr', 'up to 2 min to Rosa', 0)`).run();
  await db.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES ('l2', 'acct_alice', 0, 'hold', 'hold:call_zdr:1', '1 more min on hold with Rosa', 0)`).run();
  await db.prepare(`INSERT INTO call_provider_legs (call_control_id, call_leg_id) VALUES ('v3:zdr', 'leg_zdr')`).run();
  return { db, ended };
}

/** Telnyx and the voice session, recording what the purge asked each for. */
function carrier(opts: { deleteFails?: boolean; sessionFails?: number } = {}) {
  const asked: string[] = [];
  let sessions = 0;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname === '/v2/recordings' && (init?.method ?? 'GET') === 'GET') {
      // Only call_zdr has a recording; like Telnyx, the filter on the leg or call finds nothing for the rest.
      const filter = [...url.searchParams].find(([k]) => k.startsWith('filter['))?.[1];
      const theirs = filter === 'leg_zdr' || filter === 'v3:zdr';
      return json(200, { data: theirs ? [{ id: 'rec_zdr', call_control_id: 'v3:zdr', call_leg_id: 'leg_zdr', status: 'completed' }] : [], meta: { total_pages: 1 } });
    }
    if (init?.method === 'DELETE' && url.pathname === '/v2/recordings/rec_zdr') {
      return opts.deleteFails ? json(503, { errors: [{ detail: 'recording store is down' }] }) : json(200, { data: { id: 'rec_zdr' } });
    }
    if (url.pathname === '/v2/webhook_deliveries') return json(200, { data: [], meta: { total_pages: 0 } });
    return json(200, { data: {} });
  }) as typeof fetch;
  const env = {
    DB: undefined as unknown as D1Database,
    TELNYX_API_KEY: 'test',
    VOICE_SESSION: {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        fetch: async (input: string | URL) => {
          asked.push(`SESSION ${id} ${new URL(String(input)).pathname}`);
          sessions++;
          if (sessions <= (opts.sessionFails ?? 0)) return new Response('storage is locked', { status: 500 });
          return new Response('ok');
        },
      }),
    },
  } as unknown as Env;
  return { env, asked, sessionCalls: () => sessions };
}

test('zero data retention bills 1.5x and leaves a normal call price alone', () => {
  assert.equal(zdrPrice(25, 0), 25);
  assert.equal(zdrPrice(25, 1), 38);
  assert.equal(zdrPrice(40, 1), 60);
  assert.equal(zdrPrice(25, false), 25);
  // Rounded up, never below the multiplier.
  assert.ok(zdrPrice(25, 1) >= 25 * 1.5);
});

test('a purge deletes the call content, the questions, the ledger notes, the session and the recording', async () => {
  const { db } = await setup();
  const { env, asked } = carrier();
  env.DB = db;
  const at = Date.now();

  assert.equal(await purgeZdrCalls(env, at), 1);

  const zdr = await db.prepare(`SELECT business, goal, brief, transcript, outcome, purged_at FROM calls WHERE id = 'call_zdr'`).first<{ business: string; goal: string; brief: string; transcript: string | null; outcome: string | null; purged_at: number | null }>();
  assert.equal(zdr!.business, DELETED);
  assert.equal(zdr!.goal, '');
  assert.equal(zdr!.transcript, null);
  assert.equal(zdr!.outcome, null);
  assert.deepEqual(JSON.parse(zdr!.brief), { on_behalf_of: '', facts: '', flexibility: '', timezone: null, max_minutes: 0 });
  assert.equal(zdr!.purged_at, at);

  const questions = await db.prepare(`SELECT COUNT(*) AS n FROM call_questions WHERE call_id = 'call_zdr'`).first<{ n: number }>();
  assert.equal(questions!.n, 0);
  const notes = await db.prepare(`SELECT note FROM ledger WHERE account_id = 'acct_alice' ORDER BY id`).all<{ note: string }>();
  assert.deepEqual(notes.results.map((r) => r.note), ['call', 'call']);
  assert.deepEqual(asked, ['SESSION call_zdr /forget', 'GET /v2/recordings', 'GET /v2/webhook_deliveries', 'DELETE /v2/recordings/rec_zdr']);

  // The other account's call is untouched, and its recording was never asked about.
  const kept = await db.prepare(`SELECT business, transcript, purged_at FROM calls WHERE id = 'call_kept'`).first<{ business: string; transcript: string; purged_at: number | null }>();
  assert.equal(kept!.business, 'Kaiser');
  assert.match(kept!.transcript, /appointment/);
  assert.equal(kept!.purged_at, null);
});

test('an answered call is recorded unless zero data retention is on', async () => {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init!.body)));
    return json(200, { data: {} });
  }) as typeof fetch;
  const env = { TELNYX_API_KEY: 'test' } as unknown as Env;

  await telnyx(env).answer('v3:normal', { webhookUrl: 'https://call4.me/webhooks/telnyx', streamUrl: 'wss://voice.call4.me/stream', callId: 'call_1', timeLimitSecs: 1800, record: true });
  assert.equal(bodies[0]!.record, 'record-from-answer');
  assert.equal(bodies[0]!.record_channels, 'single');
  assert.equal(bodies[0]!.record_format, 'wav');

  await telnyx(env).answer('v3:zdr', { webhookUrl: 'https://call4.me/webhooks/telnyx', streamUrl: 'wss://voice.call4.me/stream', callId: 'call_2', timeLimitSecs: 1800, record: false });
  assert.equal('record' in bodies[1]!, false);
  assert.equal('record_channels' in bodies[1]!, false);
});

test('a call paid up front with x402 is never offered zero data retention, which would cost more than was paid', () => {
  const parsed = x402CallInput.parse({ to: '+14155550123', business: 'Rosa', goal: 'Ask their hours', category: 'general', zero_data_retention: true });
  assert.equal('zero_data_retention' in parsed, false);
  assert.equal(placeCallInput('agents').parse({ to: '+14155550123', business: 'Rosa', goal: 'Ask their hours', category: 'general', zero_data_retention: true }).zero_data_retention, true);
});
