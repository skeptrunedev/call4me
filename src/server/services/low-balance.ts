import { now } from '../lib/ids';
import { errorText } from '../lib/errors';
import { isRecipientRejected, makeMessenger, type Messenger } from '../lib/messaging';
import { trackEmailHtml } from '../lib/email-tracking';
import { recordEvent } from './events';
import { accounts } from './accounts';
import { pricePerMinute } from './dialer';
import { addCreditsPath } from './drip';

/**
 * The email for a call refused because the balance can't pay for its first minute. The refusal
 * tells the agent to add credits, and the user may never see that: chloem0910's ChatGPT was
 * refused at $0.12 and nothing reached them (Nov 22, 2026). An incoming call turned away for the
 * same reason tells nobody at all: its caller hears ringing. services/calls.ts and
 * services/dialer.ts record the refusal on the account; the every-minute cron sends this with the
 * add-credits link that goes straight to Stripe Checkout (routes/public.tsx /add), at most once a
 * day per account.
 */

const SUBJECT = 'Add credits to keep making calls';
const INBOUND_SUBJECT = "Your call4me number couldn't answer a call";

/** A refusal older than this is stale: the user has moved on, and the email would read as spam. */
const FRESH_MS = 60 * 60_000;

/** At most one email a day, however often an agent retries a refused call. */
const EVERY_MS = 24 * 60 * 60_000;

/** How long a send keeps its claim, as for the low-credit hold email (services/low-credits.ts). */
const CLAIM_MS = 2 * 60_000;

/** Calls in progress holding an account's credits, which come back when they end. */
const LIVE_HOLDS = `calls.status IN ('queued','dialing','in_progress') AND calls.hold_cents > 0`;

/**
 * Still worth sending at `?1`: a fresh refusal, no email in the last day, and not claimed. A
 * refused outgoing call also waits out the calls in progress holding credits, which may come back
 * when they end (then the email is called off: the agent was told why, and can try again). A
 * caller turned away is news whatever the credits do next, and nobody else heard of it, so it goes
 * out at once. Waiting on the calls called it off once their credits came back, and rubin11204
 * never heard of a caller turned away (Dec 17); a call running past the hour would have made it
 * stale.
 */
const DUE = `low_balance_refused_at > ?1 - ${FRESH_MS}
  AND (low_balance_email_at IS NULL OR low_balance_email_at <= ?1 - ${EVERY_MS})
  AND (low_balance_email_claim_until IS NULL OR low_balance_email_claim_until <= ?1)
  AND (low_balance_inbound_at > ?1 - ${FRESH_MS} OR NOT EXISTS (SELECT 1 FROM calls WHERE calls.account_id = accounts.id AND ${LIVE_HOLDS}))`;

const esc = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const usd = (cents: number) => `$${(Math.max(0, cents) / 100).toFixed(2)}`;

/**
 * `inbound`: an incoming call was the one turned away, which the user has heard nothing about,
 * with the calls in progress holding credits now and the price of a minute. A balance that covers
 * a minute again (held credits came back, or credits were added) needs no link.
 */
export function lowBalanceEmail(
  balanceCents: number,
  link: string,
  inbound: { held: { calls: number; cents: number }; pricePerMinuteCents: number } | null = null,
): { subject: string; text: string; html: string } {
  const balance = `your balance is ${usd(balanceCents)}, less than a minute of calling`;
  let text: string;
  if (!inbound) text = `call4me couldn't place your last call: ${balance}.\n\nAdd credits, then ask your assistant to try again: ${link}`;
  else if (balanceCents >= inbound.pricePerMinuteCents)
    text = `Someone called your call4me number, and call4me couldn't answer: at that moment your balance was less than a minute of calling (calls in progress hold credits until they end).\n\nYour balance is now ${usd(balanceCents)}, enough to answer the next one.`;
  else {
    const { calls, cents } = inbound.held;
    const held = calls ? `, with ${usd(cents)} held for ${calls} call${calls === 1 ? '' : 's'} in progress until ${calls === 1 ? 'it ends' : 'they end'}` : '';
    text = `Someone called your call4me number, and call4me couldn't answer: ${balance}${held}.\n\nAdd credits so it can answer the next one: ${link}`;
  }
  const html = text.split('\n\n').map((p) => `<p>${esc(p).replace(esc(link), `<a href="${esc(link)}">add credits</a>`)}</p>`).join('\n');
  return { subject: inbound ? INBOUND_SUBJECT : SUBJECT, text, html };
}

/**
 * Email every account refused a call for its balance in the last hour, once a day at most. Credits
 * added since a refused outgoing call call it off. A claim keeps overlapping cron runs from sending twice; an
 * interrupted send is retried once it lapses, and an address that bounces isn't tried again for a
 * day. Returns the emails sent.
 */
export async function emailLowBalanceRefusals(env: Env, messenger: Messenger = makeMessenger(env), at = now()): Promise<number> {
  const db = env.DB;
  const { results } = await db.prepare(`SELECT id, email, low_balance_inbound_at FROM accounts WHERE ${DUE}`).bind(at).all<{ id: string; email: string; low_balance_inbound_at: number | null }>();
  let sent = 0;
  for (const { id, email, low_balance_inbound_at: inboundAt } of results) {
    const until = at + CLAIM_MS;
    const claim = await db.prepare(`UPDATE accounts SET low_balance_email_claim_until = ?2 WHERE id = ?3 AND ${DUE}`).bind(at, until, id).run();
    if (!claim.meta.changes) continue;
    const release = (emailedAt: number | null) =>
      db.prepare(`UPDATE accounts SET low_balance_email_at = COALESCE(?, low_balance_email_at), low_balance_email_claim_until = NULL WHERE id = ? AND low_balance_email_claim_until = ?`).bind(emailedAt, id, until).run();
    try {
      // A caller turned away within the hour is the news, whatever else was refused since.
      const inbound = (inboundAt ?? 0) > at - FRESH_MS;
      if (!inbound && (await accounts(db).fundsCents(id)) >= pricePerMinute(env)) {
        await db.prepare(`UPDATE accounts SET low_balance_refused_at = NULL, low_balance_email_claim_until = NULL WHERE id = ? AND low_balance_email_claim_until = ?`).bind(id, until).run();
        console.log('low balance email called off, credits were added', id);
        continue;
      }
      const link = `https://${env.CANONICAL_HOST}${await addCreditsPath(env.BETTER_AUTH_SECRET, id)}`;
      const held = inbound
        ? ((await db.prepare(`SELECT COUNT(*) AS calls, CAST(COALESCE(SUM(hold_cents), 0) AS BIGINT) AS cents FROM calls WHERE calls.account_id = ? AND ${LIVE_HOLDS}`).bind(id).first<{ calls: number; cents: number }>()) ?? { calls: 0, cents: 0 })
        : null;
      const { subject, text, html } = lowBalanceEmail(await accounts(db).balanceCents(id), link, held && { held, pricePerMinuteCents: pricePerMinute(env) });
      const campaign = inbound ? 'low_balance_inbound' : 'low_balance';
      const tracked = await trackEmailHtml(html, { origin: `https://${env.CANONICAL_HOST}`, secret: env.BETTER_AUTH_SECRET, accountId: id, campaign });
      await messenger.sendEmail(email, subject, text, tracked);
      await recordEvent(env, { accountId: id, name: 'email_sent', props: { campaign } });
      await release(at);
      console.log('low balance email sent', id);
      sent++;
    } catch (err) {
      console.error('low balance email failed', id, errorText(err));
      await release(isRecipientRejected(err) ? at : null);
    }
  }
  return sent;
}
