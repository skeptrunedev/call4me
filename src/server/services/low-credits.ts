import { now } from '../lib/ids';
import { errorText } from '../lib/errors';
import { isRecipientRejected, makeMessenger, type Messenger } from '../lib/messaging';
import { trackEmailHtml } from '../lib/email-tracking';
import { recordEvent } from './events';
import { accounts } from './accounts';
import { callStore, LIMITS, type CallRow, type CreditOutlook } from './call-store';
import { callPrice } from './dialer';
import { addCreditsPath } from './drip';

/**
 * The email for a call on hold that is about to run out of credits. A hold that runs past the
 * call's time limit holds more credits there and keeps waiting; one the balance can't fund wraps up
 * and loses its place in the queue. The voice session sees that coming and records it on the call
 * (callStore.lowCredits): it alone knows the call's limit, and the voice Worker has no mail
 * credentials. This sends it, every minute, while the call is still on hold and before it wraps up.
 * Credits added in time are held at the next limit like any others, and a warning they made untrue
 * before it went out is called off instead (fundsNextExtension).
 */

/**
 * Whether the account can now fund its call's next hold extension in full, the test the voice
 * session warned on (callStore.projectCredits): credits were added since, and the hold carries on.
 * call_qz3qenug5hlh2wp0's owner added $10 at 10:17:52 PM PT and was emailed at 10:19 that their
 * call was about to run out, inviting a second payment. The account's other live calls take their
 * extensions at their limits first, so credits that one of them takes before this call's limit
 * don't call it off. A call whose session hasn't published its limit is tested on its own.
 */
async function fundsNextExtension(env: Env, row: CallRow, outlook: CreditOutlook | null): Promise<boolean> {
  if (outlook) return outlook.holding.nextInFull;
  return (await accounts(env.DB).fundsCents(row.account_id)) >= LIMITS.holdExtensionMinutes * callPrice(env, row);
}

/**
 * How long a send keeps its claim. Overlapping cron runs don't send twice, and an interrupted send
 * is retried once it lapses: sooner than the number renewal email's five minutes, since a warning
 * leaves the user minutes, not days.
 */
const CLAIM_MS = 2 * 60_000;

const SUBJECT = 'Your call on hold is about to run out of credits';
const SUBJECT_MANY = 'Your calls on hold are about to run out of credits';

/**
 * How long the current hold must have lasted before its warning goes out. The voice session queues
 * the warning as soon as a hold starts near the time limit, and a recorded greeting or menu counts as
 * hold: Tokyo Disney Resort's recording ended after 56s, a person answered, and the user had already
 * been told their hold was running out with 24 minutes of credits left (call_9pcdwl0vhq0l82iy). A
 * hold that lasts this long is a real one, and the wait costs the warning little of its lead.
 */
const SETTLED_HOLD_MS = 2 * 60_000;

/**
 * A deadline this close counts the holds before the one under way toward SETTLED_HOLD_MS. An
 * advocate who puts the call on hold between questions does it a minute at a time: at
 * call_fnprde2sv58ic0wg three holds of 63, 77 and 55 seconds never set the warning off, and it went
 * out 21 seconds before the call hung up (Dec 9). Further off, the wait for the current hold costs
 * little lead, and counting them warned call_04z5mvbbe933jd5z 13 seconds into a hold with 31
 * minutes of credits left, 94 seconds before a person came on (Dec 9).
 */
const SOON_MS = 10 * 60_000;

/** A deadline this close is warned about as soon as the hold starts: every minute of notice counts. */
const URGENT_MS = 5 * 60_000;

/**
 * Credits are the account's, not the call's, so one warning covers every call drawing on them. A
 * call on an account emailed this recently waits until this has passed, and is warned then if it is
 * still due. acaciocosta's five calls to Sam's Clubs on hold at once ran low one after another and
 * sent five emails in four minutes, each with its own minutes left (Dec 22). Calls due at the same
 * run share one email (warnLowCreditHolds).
 */
const REPEAT_MS = 10 * 60_000;

/**
 * Still worth sending at `?1`: on hold, long enough to be a real hold (over the whole call with the
 * deadline soon) or with the deadline close, before that deadline, not already sent, refused or
 * claimed, and no call on the account warned within REPEAT_MS.
 */
const DUE = `status = 'in_progress' AND hold_since IS NOT NULL AND low_credit_deadline_at > ?1
  AND (hold_since <= ?1 - ${SETTLED_HOLD_MS}
    OR (hold_seconds * 1000 + ?1 - hold_since >= ${SETTLED_HOLD_MS} AND low_credit_deadline_at <= ?1 + ${SOON_MS})
    OR low_credit_deadline_at <= ?1 + ${URGENT_MS})
  AND low_credit_email_sent_at IS NULL AND low_credit_email_rejected_at IS NULL
  AND (low_credit_email_claim_until IS NULL OR low_credit_email_claim_until <= ?1)
  AND NOT EXISTS (SELECT 1 FROM calls warned WHERE warned.account_id = calls.account_id AND warned.low_credit_email_sent_at > ?1 - ${REPEAT_MS})`;

/** A call DUE selects: on hold, with a deadline. */
type Due = CallRow & { hold_since: number; low_credit_deadline_at: number };

const minutes = (n: number) => (n === 1 ? 'minute' : 'minutes');

const esc = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * One call's line in the email at `at`, in minutes from then: the user's timezone isn't known, so no
 * clock times. The time on hold is the call's in all, the hold under way and those before it, as DUE
 * counts it. The business is left out for zero data retention, which deletes it with the call's
 * content (services/zdr.ts), and for incoming calls, whose row names the task or "incoming call".
 *
 * The voice session's deadline holds to the end. `talkRunsOutAt` is when the credits run out if the
 * call talks from now on instead, at full price: sooner, it is given too. vera's call to T-Mobile had
 * its user on it, mostly talking between short holds, and it hung up at its limit 14 minutes after
 * an email that said 21 (Dec 18).
 */
function callMinutes(row: Due, at: number, talkRunsOutAt: number | null) {
  const named = row.direction === 'outbound' && !row.zdr;
  const held = Math.max(1, Math.floor((row.hold_seconds * 1000 + at - row.hold_since) / 60_000));
  const left = Math.max(1, Math.floor((row.low_credit_deadline_at - at) / 60_000));
  const talk = talkRunsOutAt === null ? left : Math.max(1, Math.floor((talkRunsOutAt - at) / 60_000));
  return { business: named ? row.business : null, held, left, talk: talk < left ? talk : null };
}

type Warned = ReturnType<typeof callMinutes>;

/** The email for one call, or for several on the same account, which share its credits. */
function lowCreditEmail(calls: Warned[], link: string): { subject: string; text: string; html: string } {
  let text: string;
  if (calls.length === 1) {
    const [{ business, held, left, talk }] = calls;
    const call = business ? `Your call to ${business}` : 'Your call';
    text =
      talk !== null
        ? `${call} has been on hold for ${held} ${minutes(held)}. Your credits cover about ${left} more ${minutes(left)} on hold, or about ${talk} once someone is talking, since talking costs twice as much. Then call4me will hang up.\n\nAdd credits and the call keeps going: ${link}`
        : `${call} has been on hold for ${held} ${minutes(held)}. Your credits cover about ${left} more ${minutes(left)}, then call4me will hang up and the call will lose its place in the queue.\n\nAdd credits and the call keeps holding: ${link}`;
  } else {
    const lines = calls.map(
      ({ business, held, left, talk }) =>
        `- ${business ? `Your call to ${business}` : 'A call'} has been on hold for ${held} ${minutes(held)}. Your credits cover about ${left} more ${minutes(left)}${talk !== null ? ` on hold, or about ${talk} once someone is talking` : ''}.`,
    );
    const talking = calls.some((c) => c.talk !== null) ? ' Talking costs twice as much as holding.' : '';
    text = `${calls.length} of your calls are on hold, and they share your credits:\n${lines.join('\n')}\n\nThen call4me will hang up each one, and a call on hold will lose its place in the queue.${talking}\n\nAdd credits and the calls keep going: ${link}`;
  }
  const html = text
    .split('\n\n')
    .map((p) => `<p>${esc(p).replace(esc(link), `<a href="${esc(link)}">add credits</a>`).replace(/\n/g, '<br>\n')}</p>`)
    .join('\n');
  return { subject: calls.length === 1 ? SUBJECT : SUBJECT_MANY, text, html };
}

/**
 * Email every account with calls the voice session found running out of credits on hold: one email
 * for all of an account's calls due at once, and none for a call while another of its calls was
 * warned within REPEAT_MS. A claim keeps overlapping cron runs from sending the same one; an
 * interrupted send is retried after it lapses. SMTP has no idempotency key, so a crash after
 * delivery but before recording it can still send a duplicate, rather than losing the warning. A
 * call off hold right now is left for a later run, in case the hold comes back before the deadline.
 * Returns the emails sent.
 */
export async function warnLowCreditHolds(env: Env, messenger: Messenger = makeMessenger(env), at = now()): Promise<number> {
  const db = env.DB;
  const { results } = await db.prepare(`SELECT * FROM calls WHERE ${DUE} ORDER BY account_id, low_credit_deadline_at`).bind(at).all<Due>();
  const byAccount = new Map<string, Due[]>();
  for (const row of results) byAccount.set(row.account_id, [...(byAccount.get(row.account_id) ?? []), row]);
  const until = at + CLAIM_MS;
  // Released, refused or marked sent only while this run's claim still holds.
  const settle = (ids: string[], set: string, value: number | null) =>
    db
      .prepare(`UPDATE calls SET ${set} = ?1, low_credit_email_claim_until = NULL WHERE id IN (${ids.map((_, i) => `?${i + 3}`).join(', ')}) AND low_credit_email_claim_until = ?2`)
      .bind(value, until, ...ids)
      .run();
  let sent = 0;
  for (const [accountId, due] of byAccount) {
    // Every call is claimed before any is sent: a sent one takes the rest out of DUE (REPEAT_MS).
    const claimed: Due[] = [];
    for (const row of due) {
      // Claimed only while still due, so the row read above still describes the call.
      const claim = await db.prepare(`UPDATE calls SET low_credit_email_claim_until = ?2 WHERE id = ?3 AND ${DUE}`).bind(at, until, row.id).run();
      if (claim.meta.changes) claimed.push(row);
    }
    const warn: { row: Due; call: Warned }[] = [];
    try {
      for (const row of claimed) {
        const outlook = await callStore(db).creditOutlook(row, at);
        if (await fundsNextExtension(env, row, outlook)) {
          // Called off for good: no deadline is no longer due, and the session warns once per call.
          await settle([row.id], 'low_credit_deadline_at', null);
          console.log('low credit warning called off, credits came back', row.id);
          continue;
        }
        warn.push({ row, call: callMinutes(row, at, outlook?.talking.runsOutAt ?? null) });
      }
      if (!warn.length) continue;
      const account = await accounts(db).byId(accountId);
      if (!account) throw new Error('low credit call account missing');
      const link = `https://${env.CANONICAL_HOST}${await addCreditsPath(env.BETTER_AUTH_SECRET, accountId)}`;
      const { subject, text, html } = lowCreditEmail(warn.map((w) => w.call), link);
      const tracked = await trackEmailHtml(html, { origin: `https://${env.CANONICAL_HOST}`, secret: env.BETTER_AUTH_SECRET, accountId, campaign: 'low_credit_hold' });
      await messenger.sendEmail(account.email, subject, text, tracked);
      await recordEvent(env, { accountId, name: 'email_sent', props: { campaign: 'low_credit_hold', calls: warn.length } });
      await settle(warn.map((w) => w.row.id), 'low_credit_email_sent_at', at);
      sent++;
    } catch (err) {
      // A call already called off no longer holds the claim, so this leaves it alone.
      const ids = claimed.map((r) => r.id);
      console.error('low credit hold email failed', ids.join(','), errorText(err));
      await settle(ids, 'low_credit_email_rejected_at', isRecipientRejected(err) ? at : null);
    }
  }
  return sent;
}
