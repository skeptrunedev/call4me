import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { addCreditsPath } from '../src/server/services/drip';
import { emailLowBalanceRefusals } from '../src/server/services/low-balance';
import type { Messenger } from '../src/server/lib/messaging';
import { d1 } from './sqlite-d1';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const at = Date.parse('2026-11-22T05:11:00Z');
let env: Env;
let sent: { to: string; subject: string; text: string; html?: string }[];
let failure: Error | null;
const messenger: Messenger = { async sendEmail(to, subject, text, html) {
  if (failure) throw failure;
  sent.push({ to, subject, text, html });
} };
const ledger = (cents: number, ref: string) =>
  env.DB.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES (?, 'acct_alice', ?, 'topup', ?, 'test', ?)`).bind(ref, cents, ref, at).run();
const refuse = (when: number) => env.DB.prepare(`UPDATE accounts SET low_balance_refused_at = ? WHERE id = 'acct_alice'`).bind(when).run();
const account = async () => ({ ...(await env.DB.prepare(`SELECT low_balance_refused_at, low_balance_email_at, low_balance_email_claim_until FROM accounts WHERE id = 'acct_alice'`).first<Record<string, number | null>>()) });

beforeEach(async () => {
  env = { DB: d1(), CANONICAL_HOST: 'call4.me', BETTER_AUTH_SECRET: 'test', PRICE_PER_MINUTE_CENTS: '25' } as Env;
  sent = []; failure = null;
  // chloem0910: $0.12 left, and their ChatGPT's call was refused a minute ago.
  await ledger(12, 'test:left');
  await refuse(at - MIN);
});

test('an account refused a call for its balance gets one email with its add-credits link, across concurrent cron runs', async () => {
  const counts = await Promise.all([emailLowBalanceRefusals(env, messenger, at), emailLowBalanceRefusals(env, messenger, at)]);
  assert.deepEqual(counts.sort(), [0, 1]);
  assert.equal(sent.length, 1);
  const link = `https://call4.me${await addCreditsPath('test', 'acct_alice')}`;
  assert.equal(sent[0].to, 'alice@example.com');
  assert.equal(sent[0].subject, 'Add credits to keep making calls');
  assert.equal(sent[0].text, `call4me couldn't place your last call: your balance is $0.12, less than a minute of calling.\n\nAdd credits, then ask your assistant to try again: ${link}`);
  assert.match(sent[0].html!, new RegExp(`<a href="${link}">add credits</a>`));
  assert.deepEqual(await account(), { low_balance_refused_at: at - MIN, low_balance_email_at: at, low_balance_email_claim_until: null });
});

test('an incoming call turned away for the balance gets the email too, saying the number could not answer', async () => {
  await env.DB.prepare(`UPDATE accounts SET low_balance_inbound_at = ? WHERE id = 'acct_alice'`).bind(at - MIN).run();
  assert.equal(await emailLowBalanceRefusals(env, messenger, at), 1);
  const link = `https://call4.me${await addCreditsPath('test', 'acct_alice')}`;
  assert.equal(sent[0].subject, "Your call4me number couldn't answer a call");
  assert.equal(sent[0].text, `Someone called your call4me number, and call4me couldn't answer: your balance is $0.12, less than a minute of calling.\n\nAdd credits so it can answer the next one: ${link}`);
  assert.match(sent[0].html!, new RegExp(`<a href="${link}">add credits</a>`));
  // An incoming call turned away over an hour before a refused outgoing one is old news.
  await env.DB.prepare(`UPDATE accounts SET low_balance_email_at = NULL, low_balance_inbound_at = ? WHERE id = 'acct_alice'`).bind(at - 2 * 60 * MIN).run();
  await emailLowBalanceRefusals(env, messenger, at + MIN);
  assert.equal(sent[1].subject, 'Add credits to keep making calls');
});

test('an agent retrying all day gets the user one email a day', async () => {
  await emailLowBalanceRefusals(env, messenger, at);
  await refuse(at + 30 * MIN);
  assert.equal(await emailLowBalanceRefusals(env, messenger, at + 31 * MIN), 0);
  await refuse(at + DAY);
  assert.equal(await emailLowBalanceRefusals(env, messenger, at + DAY + MIN), 1);
  assert.equal(sent.length, 2);
});

test('credits added since the refusal call the email off', async () => {
  await ledger(1000, 'test:topup');
  assert.equal(await emailLowBalanceRefusals(env, messenger, at), 0);
  assert.equal(sent.length, 0);
  assert.equal((await account())!.low_balance_refused_at, null);
});

test('a refusal over an hour old is not emailed about', async () => {
  await refuse(at - 61 * MIN);
  assert.equal(await emailLowBalanceRefusals(env, messenger, at), 0);
});

test('a failed send is retried once its claim lapses', async () => {
  failure = new Error('smtp timeout');
  assert.equal(await emailLowBalanceRefusals(env, messenger, at), 0);
  assert.deepEqual(await account(), { low_balance_refused_at: at - MIN, low_balance_email_at: null, low_balance_email_claim_until: null });
  failure = null;
  assert.equal(await emailLowBalanceRefusals(env, messenger, at + MIN), 1);
});

test('a caller turned away while calls hold the credits is emailed about right away, with what they hold', async () => {
  // pstatev94 (Dec 10): four calls held the whole balance and ran it out, and two callers to their
  // number were turned away at 4:15 PM PT. Nothing was recorded, so the owner never heard of them.
  await env.DB.prepare(`UPDATE accounts SET low_balance_inbound_at = ? WHERE id = 'acct_alice'`).bind(at - MIN).run();
  const live = (id: string) => env.DB.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, hold_cents, created_at) VALUES (?, 'acct_alice', '+14155550100', 'Northside Clinic', 'book a visit', '{}', 'in_progress', 400, 0)`).bind(id).run();
  await live('call_one');
  assert.equal(await emailLowBalanceRefusals(env, messenger, at), 1, 'a caller turned away is news whatever the held credits do next');
  const link = `https://call4.me${await addCreditsPath('test', 'acct_alice')}`;
  assert.equal(sent[0].subject, "Your call4me number couldn't answer a call");
  assert.equal(sent[0].text, `Someone called your call4me number, and call4me couldn't answer: your balance is $0.12, less than a minute of calling, with $4.00 held for 1 call in progress until it ends.\n\nAdd credits so it can answer the next one: ${link}`);
  await live('call_two');
  await env.DB.prepare(`UPDATE accounts SET low_balance_email_at = NULL WHERE id = 'acct_alice'`).run();
  await emailLowBalanceRefusals(env, messenger, at + MIN);
  assert.match(sent[1].text, /with \$8\.00 held for 2 calls in progress until they end\./);
});

test('a caller turned away while a call held the credits is emailed about even once they come back', async () => {
  // rubin11204 (Dec 17): a call answered at 10:21 AM PT held $1.50 of their $1.69, and a second
  // caller 52 seconds later was turned away with 19 cents free. The first call ended 31 seconds
  // after that and its unused $1.00 came back, which read as credits added: the email was called
  // off, and they never heard of the caller.
  await env.DB.prepare(`UPDATE accounts SET low_balance_inbound_at = ? WHERE id = 'acct_alice'`).bind(at - MIN).run();
  await ledger(400, 'test:released');
  assert.equal(await emailLowBalanceRefusals(env, messenger, at), 1);
  assert.equal(sent[0].subject, "Your call4me number couldn't answer a call");
  assert.equal(sent[0].text, "Someone called your call4me number, and call4me couldn't answer: at that moment your balance was less than a minute of calling (calls in progress hold credits until they end).\n\nYour balance is now $4.12, enough to answer the next one.");
  assert.doesNotMatch(sent[0].html!, /href/, 'nothing to add');
  assert.deepEqual(await account(), { low_balance_refused_at: at - MIN, low_balance_email_at: at, low_balance_email_claim_until: null });
});

test('an outgoing call refused for the balance is not emailed about once credits held by a call come back', async () => {
  // The agent was told why, and can place it again now.
  await env.DB.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, hold_cents, created_at) VALUES ('call_one', 'acct_alice', '+14155550100', 'Northside Clinic', 'book a visit', '{}', 'in_progress', 400, 0)`).run();
  assert.equal(await emailLowBalanceRefusals(env, messenger, at), 0, 'the credits may come back when it ends');
  assert.deepEqual(await account(), { low_balance_refused_at: at - MIN, low_balance_email_at: null, low_balance_email_claim_until: null }, 'still waiting');
  await env.DB.prepare(`UPDATE calls SET status = 'completed' WHERE id = 'call_one'`).run();
  await ledger(400, 'test:released');
  assert.equal(await emailLowBalanceRefusals(env, messenger, at + MIN), 0);
  assert.equal(sent.length, 0);
});
