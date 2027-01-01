import assert from 'node:assert/strict';
import test from 'node:test';
import type { Messenger } from '../src/server/lib/messaging';
import { accounts, type Account } from '../src/server/services/accounts';
import { OUT_OF_CREDITS } from '../src/server/services/call-store';
import { calls } from '../src/server/services/calls';
import { emailLowBalanceRefusals } from '../src/server/services/low-balance';
import { d1 } from './sqlite-d1';

const alice = { id: 'acct_alice', email: 'alice@example.com', display_name: 'Alice', zdr: 0 } as Account;

/** A one-minute call that used all its credits and ended for `reason`; the emails the cron then sends. */
async function emailsAfter(reason: string, set = '') {
  const DB = d1();
  const env = { DB, BETTER_AUTH_SECRET: 'test-secret', CANONICAL_HOST: 'call4.me', PRICE_PER_MINUTE_CENTS: '25' } as unknown as Env;
  await accounts(DB).post(alice.id, 25, 'topup', 'test:credits');
  const db = calls(DB);
  const { call } = await db.create(alice, { to: '+1 503 266 1156', business: 'Taxi Cortina', category: 'general', goal: 'Book a taxi.', details: { questions: 'Is a taxi free?' } }, 25);
  const at = Date.now();
  await DB.prepare(`UPDATE calls SET status = 'in_progress', answered_at = ?1, audio_at = ?1${set} WHERE id = ?2`).bind(at - 60_000, call.id).run();
  await db.hangingUp(call.id, reason);
  await db.finish(call.id, { status: 'completed', pricePerMinuteCents: 25, at });
  const sent: { subject: string; text: string }[] = [];
  const messenger = { sendEmail: async (_to: string, subject: string, text: string) => void sent.push({ subject, text }) } as unknown as Messenger;
  await emailLowBalanceRefusals(env, messenger, at + 1000);
  await emailLowBalanceRefusals(env, messenger, at + 2000);
  return sent;
}

test('a call cut off when its credits ran out sends one add-credits email', async () => {
  const sent = await emailsAfter(OUT_OF_CREDITS);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /^Your call to Taxi Cortina was cut off because your credits ran out: your balance is \$0\.00/);
  assert.match(sent[0].text, /https:\/\/call4\.me\/add/);
});

test('a zero data retention cutoff does not name the business', async () => {
  const [{ text }] = await emailsAfter(OUT_OF_CREDITS, ', zdr = 1');
  assert.match(text, /^Your last call was cut off/);
});

test('no email when the on-hold warning already went out, or the call ended for another reason', async () => {
  assert.deepEqual(await emailsAfter(OUT_OF_CREDITS, ', low_credit_email_sent_at = 1'), []);
  assert.deepEqual(await emailsAfter('the call reached its time limit'), []);
});
