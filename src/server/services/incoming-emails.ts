import { now } from '../lib/ids';
import { errorText } from '../lib/errors';
import { isRecipientRejected, makeMessenger, type Messenger } from '../lib/messaging';
import { trackEmailHtml } from '../lib/email-tracking';
import { recordEvent } from './events';
import { formatPhone } from '../lib/phone';
import { accounts } from './accounts';
import type { CallRow, Outcome } from './call-store';

/**
 * The email for each call call4me answers on an account's numbers, unless the account turned it off
 * (/account#answering): a business calling back about a task, or anyone else leaving a message.
 * Until then the result only showed in the call list, where nobody looks unprompted. A customer with
 * zero data retention asked for it (Nov 28, 2026): that deletes each call an hour after it ends, so
 * this email is their copy of what the callback said.
 *
 * The every-minute cron sends it once the call's outcome is written (routes/webhooks.ts writeRecap),
 * never the call itself, so nothing here touches a call in progress. A claim keeps overlapping runs
 * from sending twice; SMTP has no idempotency key, so a crash between delivery and recording it can
 * still send a duplicate rather than lose the email (as services/low-credits.ts).
 */

/** How long after a call ends its email may still go out: past this, a cron outage has made it old news. */
const FRESH_MS = 6 * 60 * 60_000;

/** How long to wait for the written outcome before sending without one: the recap failed. */
export const RECAP_WAIT_MS = 10 * 60_000;

/** How long a send keeps its claim. */
const CLAIM_MS = 2 * 60_000;

/** Emails per run, each an SMTP connection: a backlog drains over a few minutes. */
const BATCH = 20;

/**
 * The hangups voice/session.ts gives a call where nobody said anything (its end_reason): a robocall
 * or a dead line has nothing to tell.
 */
export const SILENT_ENDINGS = ['nobody on the incoming call said a word', 'nobody came on the line'];

/**
 * Still due at `?1`: an incoming call we answered, ended within FRESH_MS and written up (or long
 * enough ago that the write-up failed), with words in it, its content not yet deleted, not emailed,
 * refused or claimed, on an account that had the email on when it ended. A call with zero data
 * retention only when the account turned the email on itself: nobody who asked us to keep nothing
 * gets a lasting copy they didn't ask for.
 */
const DUE = `direction = 'inbound' AND answered_at IS NOT NULL AND ended_at IS NOT NULL AND purged_at IS NULL
  AND ended_at > ?1 - ${FRESH_MS} AND (outcome IS NOT NULL OR ended_at <= ?1 - ${RECAP_WAIT_MS})
  AND (end_reason IS NULL OR end_reason NOT IN (${SILENT_ENDINGS.map((r) => `'${r}'`).join(', ')}))
  AND incoming_email_sent_at IS NULL AND incoming_email_rejected_at IS NULL
  AND (incoming_email_claim_until IS NULL OR incoming_email_claim_until <= ?1)
  AND EXISTS (SELECT 1 FROM accounts a WHERE a.id = calls.account_id AND a.incoming_call_emails_since <= calls.ended_at
    AND (calls.zdr = 0 OR a.incoming_call_emails_chosen = 1))`;

/** The business name an incoming call's row has when it isn't about anyone we called (services/dialer.ts answerInbound). */
const UNKNOWN_CALLER = 'incoming call';

const esc = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** "phone_given" -> "phone given". */
const label = (field: string) => field.replace(/_/g, ' ');

/** Who called, what came of it and where to see the call; for zero data retention, that this is the copy that stays. */
export function incomingCallEmail(row: CallRow, origin: string): { subject: string; text: string; html: string } {
  const number = formatPhone(row.to_number);
  const known = row.business !== UNKNOWN_CALLER;
  const subject = `${row.callback_for ? 'Callback' : 'Call'} from ${known ? row.business : number}`;
  const outcome = row.outcome ? (JSON.parse(row.outcome) as Outcome) : null;
  const zdr = row.zdr === 1;
  const link = `${origin}/account/calls/${row.id}`;
  const settings = `${origin}/account#answering`;
  const about = row.callback_for ? `, calling back about your call to them: ${row.goal.trim().replace(/[.!?]+$/, '')}` : '';
  const details = Object.entries(outcome?.details ?? {}).map(([field, value]) => `${label(field)}: ${String(value)}`);
  const paragraphs = [
    `${known ? row.business : 'Someone'} called your call4me number ${formatPhone(row.from_number ?? '')} from ${number}${about}. call4me answered.`,
    outcome?.summary ?? `call4me couldn't write up this call. Open it to read the transcript${zdr ? ' within the hour' : ''}.`,
    ...(details.length ? [details.join('\n')] : []),
    `Open the call: ${link}`,
    ...(zdr ? ['This call has zero data retention, so call4me deletes it an hour after it ended. This email is the copy that stays.'] : []),
    `You get this email for each call call4me answers on your numbers. Turn it off on your account page: ${settings}`,
  ];
  const text = paragraphs.join('\n\n');
  const html = paragraphs
    .map((p) => `<p>${esc(p).replace(/\n/g, '<br>').replace(esc(link), `<a href="${esc(link)}">${esc(link)}</a>`).replace(esc(settings), `<a href="${esc(settings)}">account page</a>`)}</p>`)
    .join('\n');
  return { subject, text, html };
}

/** Email every incoming call that came due, once each. Returns the emails sent. */
export async function emailIncomingCalls(env: Env, messenger: Messenger = makeMessenger(env), at = now()): Promise<number> {
  const db = env.DB;
  const { results } = await db.prepare(`SELECT * FROM calls WHERE ${DUE} ORDER BY ended_at LIMIT ${BATCH}`).bind(at).all<CallRow>();
  let sent = 0;
  for (const row of results) {
    const { id } = row;
    const until = at + CLAIM_MS;
    // Claimed only while still due, so the row read above still describes the call.
    const claim = await db.prepare(`UPDATE calls SET incoming_email_claim_until = ?2 WHERE id = ?3 AND ${DUE}`).bind(at, until, id).run();
    if (!claim.meta.changes) continue;
    try {
      const account = await accounts(db).byId(row.account_id);
      if (!account) throw new Error('incoming call account missing');
      const { subject, text, html } = incomingCallEmail(row, `https://${env.CANONICAL_HOST}`);
      const tracked = await trackEmailHtml(html, { origin: `https://${env.CANONICAL_HOST}`, secret: env.BETTER_AUTH_SECRET, accountId: account.id, campaign: 'incoming_call' });
      await messenger.sendEmail(account.email, subject, text, tracked);
      await recordEvent(env, { accountId: account.id, name: 'email_sent', props: { campaign: 'incoming_call' } });
      await db.prepare(`UPDATE calls SET incoming_email_sent_at = ?, incoming_email_claim_until = NULL WHERE id = ? AND incoming_email_claim_until = ?`).bind(at, id, until).run();
      console.log('incoming call email sent', id);
      sent++;
    } catch (err) {
      console.error('incoming call email failed', id, errorText(err));
      await db
        .prepare(`UPDATE calls SET incoming_email_rejected_at = ?, incoming_email_claim_until = NULL WHERE id = ? AND incoming_email_claim_until = ?`)
        .bind(isRecipientRejected(err) ? at : null, id, until)
        .run();
    }
  }
  return sent;
}
