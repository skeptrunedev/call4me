import assert from 'node:assert/strict';
import test from 'node:test';
import type { Messenger } from '../src/server/lib/messaging';
import { accounts } from '../src/server/services/accounts';
import { emailIncomingCalls } from '../src/server/services/incoming-emails';
import { d1 } from './sqlite-d1';

/** How many emails one answered call sends a new account, with zero data retention or not, after it `chose` a setting. */
async function emailsFor(zdr: 0 | 1, chose?: boolean) {
  const DB = d1();
  const env = { DB, BETTER_AUTH_SECRET: 'test-secret', CANONICAL_HOST: 'call4.me' } as unknown as Env;
  const account = await accounts(DB).ensure('carol@example.com');
  if (chose !== undefined) await accounts(DB).setIncomingCallEmails(account.id, chose);
  const at = Date.now() + 60_000;
  await DB.prepare(
    `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, zdr, created_at, answered_at, ended_at, outcome)
     VALUES ('call_in', ?1, 'inbound', '+15032661156', '+12025550100', 'incoming call', 'take a message', '{}', 'completed', ?2, ?3, ?3, ?3, '{"result":"done","summary":"Sam called.","details":{}}')`,
  ).bind(account.id, zdr, at).run();
  let sent = 0;
  const messenger = { sendEmail: async () => void sent++ } as unknown as Messenger;
  await emailIncomingCalls(env, messenger, at + 1000);
  await emailIncomingCalls(env, messenger, at + 2000);
  return sent;
}

test('an incoming call is emailed once unless the account turned that off', async () => {
  assert.equal(await emailsFor(0), 1);
  assert.equal(await emailsFor(0, false), 0);
});

test('a call with zero data retention is emailed only to an account that turned the emails on itself', async () => {
  assert.equal(await emailsFor(1), 0);
  assert.equal(await emailsFor(1, true), 1);
});
