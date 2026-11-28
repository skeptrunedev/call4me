/**
 * Zero data retention for a single call, its callback, and the email for each incoming call, end to
 * end on staging.
 *
 *   npm run staging:zdr-callback-test
 *
 * 1. Staging's business account, which has zero data retention off, places a call to its own number
 *    with zero_data_retention: true: the call is stamped and priced for it.
 * 2. That call is marked as having left a voicemail, as a real one waits for its callback, and a second
 *    call without zero data retention goes to the same number: the leg that answers it may finish the
 *    private task, so it gets zero data retention too (1.5x, not recorded).
 * 3. With "email me each incoming call" on for the account, the site's email step (services/
 *    incoming-emails.ts) runs against staging's D1, since staging has no crons, and prints the email
 *    for that answered leg.
 *
 * Restores the account's email setting and leaves both calls ended.
 */
import { readFileSync } from 'node:fs';
import { emailIncomingCalls } from '../src/server/services/incoming-emails';
import type { Messenger } from '../src/server/lib/messaging';
import { business, call, db, sleep, untilAnswered, untilTalking, verdict } from './staging-api';

interface Leg { id: string; direction: string; zdr: number; callback_for: string | null; outcome: string | null; ended_at: number | null; status: string; cost_cents: number | null; billed_seconds: number | null }
const legs = async (since: number) =>
  (await db.prepare(`SELECT id, direction, zdr, callback_for, outcome, ended_at, status, cost_cents, billed_seconds FROM calls WHERE account_id = ? AND created_at >= ? ORDER BY created_at`).bind(business.id, since).all<Leg>()).results;

/** Places a call to staging's own number, lets the two assistants talk, hangs up, and waits for both legs to end. */
async function talk(label: string, extra: Record<string, unknown>): Promise<{ id: string; legs: Leg[] }> {
  const since = Date.now() - 1000;
  const placed = await call('POST', '/calls', {
    to: business.phone_number,
    business: 'Staging ZDR Test',
    goal: 'Ask what they can help with and what their hours are.',
    category: 'general',
    details: { questions: 'What are your hours, and what can you help with?' },
    timezone: 'America/Los_Angeles',
    max_minutes: 3,
    ...extra,
  });
  console.log(`${label}: placed ${placed.id}`);
  await untilAnswered(placed.id, placed.status);
  if (!(await untilTalking(placed.id))) console.log(`${label}: the assistants never got talking; hanging up anyway`);
  await sleep(6_000);
  await call('POST', `/calls/${placed.id}/hang-up`).catch(() => {});
  for (let i = 0; i < 30; i++) {
    const rows = await legs(since);
    if (rows.length >= 2 && rows.every((r) => r.ended_at)) return { id: placed.id, legs: rows };
    await sleep(2_000);
  }
  throw new Error(`${label}: both legs never ended`);
}

const account = await db.prepare(`SELECT zdr, incoming_call_emails_since FROM accounts WHERE id = ?`).bind(business.id).first<{ zdr: number; incoming_call_emails_since: number | null }>();
if (!account) throw new Error('no staging business account');
if (account.zdr) throw new Error('staging-test@call4.me has zero data retention on: this test needs it off');
const emailsSince = Date.now();
await db.prepare(`UPDATE accounts SET incoming_call_emails_since = ? WHERE id = ?`).bind(emailsSince, business.id).run();

try {
  const first = await talk('private call', { zero_data_retention: true });
  const private_ = first.legs.find((l) => l.id === first.id)!;
  // The voicemail it would have left: an open task for the number that calls back.
  await db.prepare(`UPDATE calls SET outcome = ? WHERE id = ?`).bind(JSON.stringify({ result: 'voicemail', summary: 'Left a voicemail asking them to call back with their hours.', details: {} }), first.id).run();

  const second = await talk('callback', {});
  const outbound = second.legs.find((l) => l.id === second.id)!;
  const answered = second.legs.find((l) => l.direction === 'inbound')!;
  console.log(`private call ${private_.id}: zdr ${private_.zdr}, ${private_.billed_seconds}s billed ${private_.cost_cents}c`);
  console.log(`second call ${outbound.id}: zdr ${outbound.zdr}; the leg that answered it ${answered.id}: zdr ${answered.zdr}, callback for ${answered.callback_for}`);

  // The recap is written after the hangup; the email waits for it.
  for (let i = 0; i < 30; i++) {
    const row = await db.prepare(`SELECT outcome FROM calls WHERE id = ?`).bind(answered.id).first<{ outcome: string | null }>();
    if (row?.outcome) break;
    await sleep(3_000);
  }
  const sent: { to: string; subject: string; text: string }[] = [];
  const capture: Messenger = { async sendEmail(to, subject, text) { sent.push({ to, subject, text }); } };
  const host = readFileSync('wrangler.staging.jsonc', 'utf8').match(/"CANONICAL_HOST":\s*"([^"]+)"/)![1];
  await emailIncomingCalls({ DB: db, CANONICAL_HOST: host } as Env, capture);
  const email = sent.find((e) => e.text.includes(`/account/calls/${answered.id}`));
  for (const e of sent) console.log(`\n--- email to ${e.to}: ${e.subject}\n${e.text}\n---`);

  const ok = verdict([
    ['the call placed with zero_data_retention: true has it, on an account without it', private_.zdr === 1],
    ['the next call, placed without it, does not have it', outbound.zdr === 0],
    ['the leg answering a callback that may finish the private task has it', answered.zdr === 1 && answered.callback_for === first.id],
    ['the answered leg was emailed, with a note that the email is the copy that stays', Boolean(email?.text.includes('This email is the copy that stays'))],
  ]);
  process.exitCode = ok ? 0 : 1;
} finally {
  await db.prepare(`UPDATE accounts SET incoming_call_emails_since = ? WHERE id = ?`).bind(account.incoming_call_emails_since, business.id).run();
}
