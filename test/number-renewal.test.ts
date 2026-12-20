import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { accounts } from '../src/server/services/accounts';
import { numbers, numberView, type NumberRow } from '../src/server/services/numbers';
import type { Messenger } from '../src/server/lib/messaging';
import { d1 } from './sqlite-d1';

const DAY = 86_400_000;
const due = Date.parse('2026-10-01T12:34:00Z');
let env: Env;
let sent: { text: string; html?: string }[];
let released: number;
let failure: string | null;
const messenger: Messenger = { async sendEmail(_to, _subject, text, html) {
  if (failure) throw new Error(failure);
  sent.push({ text, html });
} };
const row = () => env.DB.prepare('SELECT * FROM numbers WHERE id = ?').bind('num').first<NumberRow>();
beforeEach(async () => {
  env = { DB: d1(), TELNYX_API_KEY: 'test', CANONICAL_HOST: 'call4.me', BETTER_AUTH_SECRET: 'test' } as Env;
  sent = []; released = 0; failure = null;
  await env.DB.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at)
    VALUES ('num', 'acct_alice', '+12025550142', 'US', 'local', 0, 100, ?, 'active', 0)`).bind(due).run();
  globalThis.fetch = (async (input, init) => {
    if (init?.method === 'DELETE') { released++; return Response.json({ data: {} }); }
    assert.match(String(input), /phone_numbers/);
    return Response.json({ data: [{ id: 'carrier_num', phone_number: '+12025550142' }] });
  }) as typeof fetch;
});

test('successful retry charges once and clears warning state for the next period', async () => {
  await numbers(env, messenger).renewDue(due);
  await accounts(env.DB).post('acct_alice', 100, 'adjustment', 'fund', 'fund');
  await Promise.all([numbers(env, messenger).renewDue(due + DAY), numbers(env, messenger).renewDue(due + DAY)]);
  const renewed = (await row())!;
  assert.equal(renewed.paid_through, due + 30 * DAY);
  assert.equal(renewed.renewal_notice_at, null);
  assert.equal(renewed.renewal_email_sent_at, null);
  assert.equal(await accounts(env.DB).balanceCents('acct_alice'), 0);
  await numbers(env, messenger).renewDue(due + 30 * DAY);
  assert.equal(sent.length, 2);
});

test('grace expires at the published deadline and releases unpaid number', async () => {
  await numbers(env, messenger).renewDue(due);
  await numbers(env, messenger).renewDue(due + 7 * DAY - 1);
  assert.equal(released, 0);
  assert.equal(numberView((await row())!, due).release_after, new Date(due + 7 * DAY).toISOString().slice(0, 10));
  await numbers(env, messenger).renewDue(due + 7 * DAY);
  assert.equal(released, 1);
  assert.equal((await row())!.status, 'released');
});
