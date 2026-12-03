import assert from 'node:assert/strict';
import test from 'node:test';
import type { Account } from '../src/server/services/accounts';
import { placeCall } from '../src/server/services/dialer';
import { d1 } from './sqlite-d1';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const alice = { id: 'acct_alice', email: 'alice@example.com', display_name: 'Alice', key_prefix: null, created_at: 0, zdr: 0 } as unknown as Account;

test("a call the carrier refuses from the user's own number goes out from their call4me number", async () => {
  // Tassos and Leonardo: Telnyx refused their verified Greek and Belgian numbers calling in their
  // own countries (PE5) and the calls failed, though their call4me numbers reach the same places.
  const db = d1();
  await db.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES ('l1', 'acct_alice', 1000, 'topup', 'test:topup', 'card', 0)`).run();
  await db.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at) VALUES ('n1', 'acct_alice', '+14155550111', 'US', 'local', 1, 0, NULL, 'active', 0)`).run();
  await db.prepare(`INSERT INTO verified_numbers (account_id, phone_number, country, method, status, created_at, verified_at) VALUES ('acct_alice', '+14155550188', 'US', 'sms', 'verified', 0, 0)`).run();
  const dialed: string[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === 'POST' && path === '/v2/calls') {
      const from = (JSON.parse(String(init.body)) as { from: string }).from;
      dialed.push(from);
      return from === '+14155550188' ? json(403, { errors: [{ code: '10010', detail: 'No Routes Found PE5. No routes found.' }] }) : json(200, { data: { call_control_id: 'v3:ok' } });
    }
    if (path.includes('/verified_numbers/')) return json(200, { data: { phone_number: '+14155550188', verified_at: '2026-10-01T00:00:00' } });
    return json(200, { data: {} });
  }) as typeof fetch;
  const session = { fetch: async () => new Response('ok') };
  const env = {
    DB: db,
    PRICE_PER_MINUTE_CENTS: '25',
    TELNYX_API_KEY: 'test',
    TELNYX_CONNECTION_ID: 'conn',
    STREAM_SECRET: 'secret',
    VOICE_HOST: 'voice.example',
    VOICE_SESSION: { idFromName: (n: string) => n, get: () => session },
  } as unknown as Env;
  const call = await placeCall(env, 'https://call4.me', alice, { to: '+1 415 555 0123', from: '+1 415 555 0188', business: 'Rosa', category: 'general', goal: 'Ask their hours', details: { questions: 'What are your hours?' } });
  assert.deepEqual(dialed, ['+14155550188', '+14155550111']);
  assert.equal(call.from_number, '+14155550111');
  assert.equal(call.ring_number, null);
  assert.equal(call.status, 'dialing');
});

test("a call into Sweden never shows the user's own Swedish number: Swedish operators drop it from abroad", async () => {
  // Hugo, 2026-12-03: two calls from his verified Swedish mobile to a friend's Swedish mobile ended
  // at once, SIP 403. Since March 2025 (PTSFS 2024:2) Swedish operators drop a call from abroad
  // showing a Swedish mobile number unless that phone is roaming abroad; fixed numbers since Nov 2024.
  const db = d1();
  await db.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES ('l1', 'acct_alice', 1000, 'topup', 'test:topup', 'card', 0)`).run();
  await db.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at) VALUES ('n1', 'acct_alice', '+14155550111', 'US', 'local', 1, 0, NULL, 'active', 0)`).run();
  await db.prepare(`INSERT INTO verified_numbers (account_id, phone_number, country, method, status, created_at, verified_at) VALUES ('acct_alice', '+46701234567', 'SE', 'sms', 'verified', 0, 0)`).run();
  const dialed: string[] = [];
  let placed = 0;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === 'POST' && path === '/v2/calls') {
      dialed.push((JSON.parse(String(init.body)) as { from: string }).from);
      return json(200, { data: { call_control_id: `v3:ok${++placed}` } });
    }
    if (path.includes('/verified_numbers/')) return json(200, { data: { phone_number: '+46701234567', verified_at: '2026-10-01T00:00:00' } });
    return json(200, { data: {} });
  }) as typeof fetch;
  const session = { fetch: async () => new Response('ok') };
  const env = {
    DB: db,
    PRICE_PER_MINUTE_CENTS: '25',
    TELNYX_API_KEY: 'test',
    TELNYX_CONNECTION_ID: 'conn',
    STREAM_SECRET: 'secret',
    VOICE_HOST: 'voice.example',
    VOICE_SESSION: { idFromName: (n: string) => n, get: () => session },
  } as unknown as Env;
  const input = { from: '+46 70 123 45 67', business: 'Sam', category: 'general', goal: 'Ask about lunch', details: { questions: 'Lunch today?' } } as const;
  const call = await placeCall(env, 'https://call4.me', alice, { ...input, to: '+46 73 123 45 67' });
  assert.deepEqual(dialed, ['+14155550111'], 'never dialed from the Swedish number');
  assert.equal(call.from_number, '+14155550111');
  // Elsewhere the Swedish number is still the caller ID the user asked for.
  dialed.length = 0;
  const abroad = await placeCall(env, 'https://call4.me', alice, { ...input, to: '+45 32 12 34 56' });
  assert.deepEqual(dialed, ['+46701234567']);
  assert.equal(abroad.from_number, '+46701234567');
});
