import assert from 'node:assert/strict';
import test from 'node:test';
import { accounts, type Account } from '../src/server/services/accounts';
import { CallError, calls, type Brief } from '../src/server/services/calls';
import { d1 } from './sqlite-d1';

const alice = { id: 'acct_alice', email: 'alice@example.com', display_name: 'Alice', zdr: 0 } as Account;
const input = {
  to: '+1 503 266 1156', business: 'Canby Utility', category: 'general',
  goal: 'Ask when the office opens.', details: { questions: 'What are your opening hours?' },
};

const refusedAt = async (db: D1Database) => (await db.prepare(`SELECT low_balance_refused_at AS at FROM accounts WHERE id = ?`).bind(alice.id).first<{ at: number | null }>())!.at;

async function setup(balance: number) {
  const db = d1();
  await accounts(db).post(alice.id, balance, 'topup', 'test:credits');
  return db;
}

test('an explicit longer cap still cannot reserve more than the balance covers', async () => {
  const db = await setup(1010);
  const { call } = await calls(db).create(alice, { ...input, max_minutes: 90 }, 25);
  assert.equal((JSON.parse(call.brief) as Brief).max_minutes, 40);
  assert.equal(call.hold_cents, 1000);
});

test('less than one minute of credits refuses a call without recording a hold', async () => {
  const db = await setup(24);
  await assert.rejects(calls(db).create(alice, input, 25), (err: unknown) => err instanceof CallError && err.status === 402);
  assert.equal(await accounts(db).balanceCents(alice.id), 24);
  assert.deepEqual(await calls(db).list(alice.id), []);
  // Recorded for the add-credits email (services/low-balance.ts).
  assert.ok((await refusedAt(db)) !== null);
});
