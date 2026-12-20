import assert from 'node:assert/strict';
import test from 'node:test';
import type { Account } from '../src/server/services/accounts';
import { CallError, calls } from '../src/server/services/calls';
import { d1 } from './sqlite-d1';

const alice = { id: 'acct_alice', email: 'alice@example.com', display_name: 'Alice', zdr: 0 } as Account;
const input = (to: string) => ({ to, business: 'A shop', category: 'general', goal: 'Ask when they open.', details: { questions: 'What are your opening hours?' } });
const refused = (message: RegExp) => (err: unknown) => err instanceof CallError && err.status === 422 && message.test(err.message);

test('calling a country call4me sells numbers in asks the agent to buy one', async () => {
  await assert.rejects(calls(d1()).validate(alice, input('+972 3 761 0000')), refused(/^calling IL numbers needs a number in IL: .*call4me_buy_number/));
});

test('calling a country call4me never calls says so, without sending the agent to buy a number', async () => {
  await assert.rejects(calls(d1()).validate(alice, input('+375 17 327 0000')), refused(/^call4me doesn't place calls to BY numbers$/));
});

test('a Singapore business is called from the account US number, at the standard price', async () => {
  // Claudia's agent was refused a Singapore number ("call4me doesn't place calls to SG numbers").
  const { pricePerMinuteTo } = await import('../src/server/services/dialer');
  await calls(d1()).validate(alice, input('+65 6123 4567'));
  assert.equal(pricePerMinuteTo({ PRICE_PER_MINUTE_CENTS: '25' } as Env, '+65 9123 4567', '+1 573 285 1172'), 25);
});

test("a number still under the carrier's review, and the user's own verified number there, are each named in the refusal", async () => {
  // An account abroad verified its own mobile and bought a number in its country, then was told
  // to buy a number to call there (Dec 19): the bought one was in review, and a verified own number
  // only sets the caller ID.
  const db = d1();
  await db.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, status, created_at) VALUES ('n_ua', 'acct_alice', '+380671234567', 'UA', 'mobile', 0, 300, 'pending', 0)`).run();
  await db.prepare(`INSERT INTO verified_numbers (id, account_id, phone_number, country, method, status, created_at, verified_at) VALUES ('v_ua', 'acct_alice', '+380501234567', 'UA', 'sms', 'verified', 0, 0)`).run();
  const refusal = await calls(db).validate(alice, input('+380 44 279 0000')).then(() => '', (err: unknown) => (err as Error).message);
  assert.match(refusal, /^calling UA numbers needs a number in UA: this account's UA number \+380 67 123 4567 is still in the carrier's regulatory review/);
  assert.doesNotMatch(refusal, /call4me_buy_number/);
  assert.match(refusal, /own verified number \+380 50 123 4567 doesn't count: it only sets the caller ID/);
});

test("the user's own verified number there is named even with no call4me number in the country", async () => {
  const db = d1();
  await db.prepare(`INSERT INTO verified_numbers (id, account_id, phone_number, country, method, status, created_at, verified_at) VALUES ('v_ua', 'acct_alice', '+380501234567', 'UA', 'sms', 'verified', 0, 0)`).run();
  await assert.rejects(calls(db).validate(alice, input('+380 44 279 0000')), refused(/^calling UA numbers needs a number in UA: .*call4me_buy_number\. The user's own verified number \+380 50 123 4567 doesn't count/));
});

test('a call missing details names its kind in a sentence that reads right for every kind', async () => {
  // "a questions for a business call needs more information" (Dec 20): the kind's name was put
  // between "a" and "call", which only reads for some kinds.
  const refusal = await calls(d1()).validate(alice, { ...input('+1 415 555 0100'), details: {} }).then(() => '', (err: unknown) => (err as Error).message);
  assert.match(refusal, /^Not calling yet: this call \(questions for a business\) needs more information from the user\. Ask them/);
});
