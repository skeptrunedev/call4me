import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Account } from '../src/server/services/accounts';
import { CallError } from '../src/server/services/calls';
import { placeDueCalls, SCHEDULE_LIMITS, scheduledCalls, scheduledView } from '../src/server/services/scheduled';
import type { SessionSetup } from '../src/server/voice/session';
import { d1 } from './sqlite-d1';

const alice = { id: 'acct_alice', email: 'alice@example.com', display_name: 'Alice', key_prefix: null, created_at: 0, zdr: 0 } as unknown as Account;

const canby = {
  to: '+1 503 266 1156',
  business: 'Canby Utility',
  category: 'general',
  goal: 'Get the utility meters registered in Alice\'s name at the new address.',
  details: { questions: 'Register the meters; ask whether a credit reference can replace the first-and-last deposit.' },
  timezone: 'America/Los_Angeles',
};

const DAY = 86_400_000;
const at = Date.parse('2026-10-02T20:00:00Z');

async function setup() {
  const db = d1();
  // The cron loads the account from the database, so it must match the one the tools were given.
  await db.prepare(`UPDATE accounts SET display_name = 'Alice' WHERE id = 'acct_alice'`).run();
  await db.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES ('l1', 'acct_alice', 1000, 'topup', 'test:topup', 'card', 0)`).run();
  return db;
}

test('a call that needs an account PIN cannot be scheduled: the PIN is never stored', async () => {
  const db = await setup();
  const input = {
    to: '+1 855 707 7328',
    business: 'Spectrum',
    category: 'internet_existing_account',
    goal: 'Lower the monthly bill.',
    on_behalf_of: 'Alice Smith',
    details: { full_name: 'Alice Smith', account_number: '123', service_address: '1 Main St', phone: '503 555 0100', account_pin: '4321', request: 'lower the bill', limits: 'up to $60/mo' },
  };
  await assert.rejects(scheduledCalls(db).schedule(alice, input, '2026-10-05T09:15:00-07:00', 'agents', at), /never stores/);
  const { results } = await db.prepare(`SELECT input FROM scheduled_calls`).all();
  assert.equal(results.length, 0);
});

/** An env whose carrier answers each dial with `dial` (Telnyx's /v2/calls), and a number to call from. */
async function dialing(t: TestContext, db: D1Database, dial: () => Response) {
  await db.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at)
    VALUES ('num_test', 'acct_alice', '+14155550100', 'US', 'local', 1, 0, 0, 'active', 0)`).run();
  const dials: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    assert.equal(String(input), 'https://api.telnyx.com/v2/calls', 'all carrier requests are intercepted');
    dials.push(String(input));
    return dial();
  });
  const env = {
    DB: db, PRICE_PER_MINUTE_CENTS: '25', CANONICAL_HOST: 'call4.me', VOICE_HOST: 'voice.test', STREAM_SECRET: 'test-secret',
    VOICE_SESSION: { idFromName: (id: string) => id, get: () => ({ fetch: async () => new Response('ok') }) },
  } as unknown as Env;
  return { env, dials };
}

const refused = () => Response.json({ errors: [{ code: 'D11', detail: 'destination number is invalid' }] }, { status: 422 });

test('the cron dials due calls once, leaves later ones, and never dials a long-missed one late', async (t) => {
  const db = await setup();
  // The carrier refuses, after the call row exists: enough to see each call dialed once.
  const { env } = await dialing(t, db, refused);
  const s = scheduledCalls(db);
  const due = await s.schedule(alice, canby, new Date(at + 60_000).toISOString(), 'agents', at);
  const later = await s.schedule(alice, canby, new Date(at + DAY).toISOString(), 'agents', at);
  const missed = await s.schedule(alice, canby, new Date(at + 60_000).toISOString(), 'agents', at);
  await db.prepare(`UPDATE scheduled_calls SET call_at = ? WHERE id = ?`).bind(at + 60_000 - SCHEDULE_LIMITS.missedAfterMs - 1, missed.id).run();

  const runAt = at + 60_000;
  const [first, second] = await Promise.all([placeDueCalls(env, runAt), placeDueCalls(env, runAt)]);
  assert.equal(first.failed + second.failed, 1);
  assert.equal(first.missed + second.missed, 1);

  const { results: callRows } = await db.prepare(`SELECT id, status FROM calls`).all<{ id: string; status: string }>();
  assert.equal(callRows.length, 1);
  const dialed = await s.forAccount('acct_alice', due.id);
  assert.equal(dialed.status, 'failed');
  assert.equal(dialed.call_id, callRows[0].id);
  assert.match(dialed.error!, /isn't a valid number/);
  assert.equal((await s.forAccount('acct_alice', later.id)).status, 'pending');
  const skipped = await s.forAccount('acct_alice', missed.id);
  assert.equal(skipped.status, 'failed');
  assert.equal(skipped.call_id, null);
  assert.match(skipped.error!, /did not dial it late/);
});
