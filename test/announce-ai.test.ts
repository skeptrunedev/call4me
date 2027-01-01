import assert from 'node:assert/strict';
import test from 'node:test';
import type { Account } from '../src/server/services/accounts';
import { calls, type PlaceCallInput } from '../src/server/services/calls';
import { d1 } from './sqlite-d1';

const alice = { id: 'acct_alice', email: 'alice@example.com', display_name: 'Alice', key_prefix: null, created_at: 0, zdr: 0 } as unknown as Account;

const input: PlaceCallInput = {
  to: '+1 415 555 0123',
  business: 'Rosa',
  category: 'general',
  goal: 'Ask their hours',
  details: { questions: 'What are your hours?' },
  announce_ai: true,
};

async function setup() {
  const db = d1();
  await db.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES ('l1', 'acct_alice', 1000, 'topup', 'test:topup', 'card', 0)`).run();
  return db;
}

test('announce_ai is saved only for the Claude review accounts', async () => {
  for (const [email, expected] of [
    ['alice@example.com', false],
    ['me@skeptrune.com', false],
    ['directory-review@call4.me', true],
    ['claude-review@call4.me', true],
    [' Directory-Review@Call4.me ', true],
  ] as const) {
    const db = await setup();
    const account = { ...alice, email };
    const created = await calls(db).create(account, input, 25);
    const brief = JSON.parse(created.call.brief) as { announce_ai?: boolean };
    assert.equal(brief.announce_ai === true, expected, email);
  }
});
