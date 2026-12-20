import assert from 'node:assert/strict';
import test from 'node:test';
import { accounts } from '../src/server/services/accounts';
import { calls } from '../src/server/services/calls';
import { lowCreditDeadline, projectCredits } from '../src/server/services/call-store';
import { callbackMinutes } from '../src/server/services/dialer';
import { d1 } from './sqlite-d1';

test('an unmetered account spends with nothing in its balance, which runs below zero; others are still refused', async () => {
  const db = d1();
  const a = accounts(db);
  await a.setUnmetered('acct_alice', true);
  assert.equal(await a.hold('acct_alice', 30 * 25, 'hold:call_1', 'up to 30 min'), true);
  assert.equal(await a.balanceCents('acct_alice'), -30 * 25);
  assert.equal(await a.fundsCents('acct_alice'), Number.POSITIVE_INFINITY);
  assert.equal(await a.hold('acct_bob', 30 * 25, 'hold:call_2', 'up to 30 min'), false);
  assert.equal(await a.fundsCents('acct_bob'), 0);
});
