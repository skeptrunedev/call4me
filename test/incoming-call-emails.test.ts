import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { beforeEach } from 'node:test';
import { accounts } from '../src/server/services/accounts';
import { emailIncomingCalls, RECAP_WAIT_MS, SILENT_ENDINGS } from '../src/server/services/incoming-emails';
import type { Messenger } from '../src/server/lib/messaging';
import { d1 } from './sqlite-d1';

/**
 * Nov 28, 2026: a customer whose agent left voicemails asked to be emailed each callback and message
 * call4me takes, since the result only showed in the call list, and with zero data retention it is
 * deleted an hour after the call.
 */
const MIN = 60_000;
const at = Date.parse('2026-11-28T23:00:00Z');
const NUMBER = '+16165550111';
const CALLER = '+18005550100';
let env: Env;
let sent: { to: string; subject: string; text: string; html?: string }[];
let failure: string | null;
const messenger: Messenger = {
  async sendEmail(to, subject, text, html) {
    if (failure) throw new Error(failure);
    sent.push({ to, subject, text, html });
  },
};
const run = (sql: string, ...values: unknown[]) => env.DB.prepare(sql).bind(...values).run();

/** An incoming call answered on Alice's number, ended `endedAgo` ago, written up unless outcome is null. */
async function incoming(id: string, opts: { account?: string; endedAgo?: number; outcome?: object | null; business?: string; goal?: string; callbackFor?: string | null; zdr?: number; endReason?: string | null; answered?: boolean; direction?: string } = {}) {
  const ended = at - (opts.endedAgo ?? 2 * MIN);
  const outcome = opts.outcome === undefined ? { result: 'done', summary: 'Moved the appointment to Friday at 10am.', details: { date: 'Friday', time: '10am', confirmation_number: 'B12' } } : opts.outcome;
  await run(
    `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, answered_at, ended_at, outcome, callback_for, zdr, end_reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 'completed', ?, ?, ?, ?, ?, ?, ?)`,
    id, opts.account ?? 'acct_alice', opts.direction ?? 'inbound', CALLER, NUMBER, opts.business ?? 'Dr. Chen', opts.goal ?? 'Move the cleaning to next week',
    opts.answered === false ? null : ended - 3 * MIN, ended, outcome ? JSON.stringify(outcome) : null, opts.callbackFor === undefined ? 'call_task' : opts.callbackFor, opts.zdr ?? 0, opts.endReason ?? null, ended - 3 * MIN,
  );
}
const sentAt = async (id: string) => (await env.DB.prepare(`SELECT incoming_email_sent_at AS s, incoming_email_rejected_at AS r FROM calls WHERE id = ?`).bind(id).first<{ s: number | null; r: number | null }>())!;

beforeEach(async () => {
  env = { DB: d1(), CANONICAL_HOST: 'call4.me' } as Env;
  sent = [];
  failure = null;
  await accounts(env.DB).setIncomingCallEmails('acct_alice', true, at - 60 * MIN);
  // The call that left the voicemail the callbacks answer.
  await run(`INSERT INTO calls (id, account_id, to_number, from_number, business, goal, brief, status, created_at) VALUES ('call_task', 'acct_alice', ?, ?, 'Dr. Chen', 'Move the cleaning to next week', '{}', 'completed', ?)`, CALLER, NUMBER, at - 120 * MIN);
});

test('a callback is emailed once, across concurrent cron runs, with who called, what came of it and a link to the call', async () => {
  await incoming('call_back', { goal: 'Move the cleaning to next week.' });
  const counts = await Promise.all([emailIncomingCalls(env, messenger, at), emailIncomingCalls(env, messenger, at)]);
  assert.deepEqual(counts.sort(), [0, 1]);
  assert.equal(await emailIncomingCalls(env, messenger, at + MIN), 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'alice@example.com');
  assert.equal(sent[0].subject, 'Callback from Dr. Chen');
  assert.equal(
    sent[0].text,
    [
      'Dr. Chen called your call4me number (616) 555-0111 from (800) 555-0100, calling back about your call to them: Move the cleaning to next week. call4me answered.',
      'Moved the appointment to Friday at 10am.',
      'date: Friday\ntime: 10am\nconfirmation number: B12',
      'Open the call: https://call4.me/account/calls/call_back',
      'You get this email for each call call4me answers on your numbers. Turn it off on your account page: https://call4.me/account#answering',
    ].join('\n\n'),
  );
  assert.match(sent[0].html!, /<a href="https:\/\/call4.me\/account\/calls\/call_back">/);
  assert.match(sent[0].html!, /date: Friday<br>time: 10am/);
  assert.equal((await sentAt('call_back')).s, at);
});

test("a message from someone we never called says who it was by their number, and a zero data retention call says the email is what stays", async () => {
  await incoming('call_msg', { business: 'incoming call', goal: 'take the call and a message', callbackFor: null, zdr: 1, outcome: { result: 'done', summary: 'Sam from the leasing office asked you to call back about the lease renewal.', details: {} } });
  assert.equal(await emailIncomingCalls(env, messenger, at), 1);
  assert.equal(sent[0].subject, 'Call from (800) 555-0100');
  assert.match(sent[0].text, /^Someone called your call4me number \(616\) 555-0111 from \(800\) 555-0100\. call4me answered\.\n\nSam from the leasing office/);
  assert.match(sent[0].text, /This call has zero data retention, so call4me deletes it an hour after it ended\. This email is the copy that stays\./);
});

test('a call not yet written up waits for its outcome, then goes out without one once the write-up has had its time', async () => {
  await incoming('call_slow', { outcome: null, endedAgo: MIN });
  assert.equal(await emailIncomingCalls(env, messenger, at), 0);
  assert.equal(await emailIncomingCalls(env, messenger, at - MIN + RECAP_WAIT_MS), 1);
  assert.match(sent[0].text, /call4me couldn't write up this call\. Open it to read the transcript\./);
});

test("nothing goes out for an account that didn't turn it on, a call from before it did, or a call with nothing to tell", async () => {
  await incoming('call_bob', { account: 'acct_bob' });
  await incoming('call_before', { endedAgo: 90 * MIN });
  await incoming('call_outbound', { direction: 'outbound' });
  await incoming('call_unanswered', { answered: false });
  for (const [i, reason] of SILENT_ENDINGS.entries()) await incoming(`call_silent${i}`, { endReason: reason, outcome: { result: 'not_possible', summary: 'Nobody spoke.' } });
  await incoming('call_purged');
  await run(`UPDATE calls SET purged_at = ? WHERE id = 'call_purged'`, at);
  assert.equal(await emailIncomingCalls(env, messenger, at), 0);
  assert.equal(sent.length, 0);

  // Turned off, then on again: still from when it was first turned on.
  await accounts(env.DB).setIncomingCallEmails('acct_alice', false);
  await incoming('call_while_off');
  assert.equal(await emailIncomingCalls(env, messenger, at), 0);
  await accounts(env.DB).setIncomingCallEmails('acct_alice', true, at);
  await accounts(env.DB).setIncomingCallEmails('acct_alice', true, at + MIN);
  const since = await env.DB.prepare(`SELECT incoming_call_emails_since AS s FROM accounts WHERE id = 'acct_alice'`).first<{ s: number }>();
  assert.equal(since!.s, at);
});

test('an address the mail server refuses is not tried again; a dropped connection is', async () => {
  await incoming('call_bounce');
  failure = 'RCPT TO failed: 550 5.1.1 user unknown';
  assert.equal(await emailIncomingCalls(env, messenger, at), 0);
  assert.equal((await sentAt('call_bounce')).r, at);
  failure = null;
  assert.equal(await emailIncomingCalls(env, messenger, at + 5 * MIN), 0);

  await incoming('call_flaky');
  failure = 'socket closed';
  assert.equal(await emailIncomingCalls(env, messenger, at), 0);
  failure = null;
  assert.equal(await emailIncomingCalls(env, messenger, at + MIN), 1);
  assert.equal(sent[0].subject, 'Callback from Dr. Chen');
});

test('the endings that skip the email are the ones the voice session gives a call nobody spoke on', () => {
  const session = readFileSync(new URL('../src/server/voice/session.ts', import.meta.url), 'utf8');
  for (const reason of SILENT_ENDINGS) assert.ok(session.includes(`this.hangup('${reason}')`), reason);
});
