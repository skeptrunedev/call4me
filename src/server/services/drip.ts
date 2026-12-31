/**
 * Signup drip: emails from Nick after someone signs up. Runs on the cron in wrangler.jsonc;
 * each step goes to an account at most once (drip_sends primary key).
 */
import { hmacHex, safeEqual } from '../lib/keys';
import { isRecipientRejected, type Messenger } from '../lib/messaging';
import { now } from '../lib/ids';
import { trackEmailHtml } from '../lib/email-tracking';
import { recordEvent } from './events';

export interface DripEmail {
  subject: string;
  /** Plain text; blank lines separate paragraphs. */
  body: string;
}

/**
 * An email's copy with placeholders: {addCredits} (this account's add-credits link, no scheme)
 * and {host} (the site as people type it). Stored in the email_templates table so the copy can
 * change without a deploy; STEPS holds the default each one falls back to.
 */
export type EmailTemplate = DripEmail;

export const PLACEHOLDERS = ['addCredits', 'host'] as const;

interface Step {
  id: string;
  /** How long after signup the step is due, in ms. */
  after: number;
  /** Only for accounts that have never placed a call: a nudge to try it, not news for a regular. */
  onlyWithoutCalls?: boolean;
  /** Only for accounts at most this old, in ms: past it a later step takes over. */
  until?: number;
  /** The copy used when the email_templates table has no valid row for this step. */
  template: EmailTemplate;
}

interface DripContext {
  /** The site's host as people type it ("call4.me"). */
  host: string;
  /** This account's add-credits link, without the scheme ("call4.me/add/..."). */
  addCredits: string;
}

/** The emails, in Nick's words. Add a step here to extend the drip. */
export const STEPS: Step[] = [
  {
    id: 'welcome',
    after: 0,
    template: {
      subject: 'welcome to Call for Me',
      body: `hey, I'm Nick, the creator of call4me. thank you so much for signing up! to make your first call: in chatgpt, add the call4me plugin at https://chatgpt.com/plugins/plugin_asdk_app_6abdec89d46c81919cda058ca9f62cb8 and sign in with this email. in claude, codex or another agent, paste the prompt from {host}/#install-prompt. you can add credits anytime at {addCredits}.

If you reply with feedback, I'm happy to give you $10 in credits. Anything helps, including how you found it and why you signed up.

Here's my cell # for imessage or whatsapp - 7379832612 .

- Nick`,
    },
  },
  {
    // Most first calls come within an hour of signing up, and the 2-day nudge brought back 8 of 171:
    // a same-day nudge while they still remember signing up, with one thing to say to their agent.
    id: 'first-call-soon',
    after: 3 * 60 * 60 * 1000,
    until: 2 * 24 * 60 * 60 * 1000,
    onlyWithoutCalls: true,
    template: {
      subject: 'your first call takes 30 seconds',
      body: `hey, nick here. you've got credits waiting on call4me and haven't made a call yet, so here's the fastest way.

in chatgpt: open https://chatgpt.com/plugins/plugin_asdk_app_6abdec89d46c81919cda058ca9f62cb8, add call4me, and sign in with this email.
in claude, codex or anything else: paste the prompt from {host}/#install-prompt.

then, in claude or codex, just say: "use call4me to call my phone and tell me what you can do." you'll hear it in about 30 seconds. in chatgpt, ask it to call a business instead, since the chatgpt version only calls businesses. after that, try something real you've been putting off, like a refund, a reservation or a quote.

stuck on any of that? reply and i'll help.

- Nick`,
    },
  },
  {
    // Every free user who paid had made a call first, and none of the ones who never called did.
    id: 'first-call',
    after: 2 * 24 * 60 * 60 * 1000,
    onlyWithoutCalls: true,
    template: {
      subject: 'did you get to try call4me?',
      body: `hey, nick here. I noticed you signed up for call4me but haven't made a call yet.

the easiest way to try it: in chatgpt, add the call4me plugin at https://chatgpt.com/plugins/plugin_asdk_app_6abdec89d46c81919cda058ca9f62cb8 and sign in with this email. in claude, codex or another agent, paste the prompt from {host}/#install-prompt. then ask it to call somewhere you've been putting off, like canceling a subscription, checking a store's hours, or getting a quote. outside chatgpt, you can even have it call your own phone first to hear what it sounds like.

if something got in the way or it wasn't clear how to start, just reply and tell me. I read every one.

- Nick`,
    },
  },
];

/** Placeholders in a template that the code doesn't fill (a typo would reach people as "{...}"). */
export function unknownPlaceholders(t: EmailTemplate): string[] {
  const known = new Set<string>(PLACEHOLDERS);
  return [...new Set([...`${t.subject}\n${t.body}`.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((name) => !known.has(name)))];
}

/** The email for one account: the template with its placeholders filled. */
export function fill(t: EmailTemplate, ctx: DripContext): DripEmail {
  const sub = (s: string) => s.replace(/\{(addCredits|host)\}/g, (_, name: keyof DripContext) => ctx[name]);
  return { subject: sub(t.subject), body: sub(t.body) };
}

/**
 * The copy for a step: its email_templates row, or the code default when there's no row or the
 * row uses a placeholder the code can't fill.
 */
export async function templateFor(db: D1Database, step: Step): Promise<EmailTemplate> {
  const row = await db.prepare(`SELECT subject, body FROM email_templates WHERE key = ?`).bind(step.id).first<EmailTemplate>();
  if (!row) return step.template;
  const unknown = unknownPlaceholders(row);
  if (unknown.length) {
    console.error('email template has unknown placeholders, using the default', step.id, unknown.join(','));
    return step.template;
  }
  return { subject: row.subject, body: row.body };
}

/** The unsubscribe link for an account, signed so it can't be forged for someone else. */
export async function unsubscribeUrl(origin: string, secret: string, accountId: string): Promise<string> {
  return `${origin}/unsubscribe?a=${encodeURIComponent(accountId)}&s=${await hmacHex(secret, `unsubscribe:${accountId}`)}`;
}

export async function validUnsubscribe(secret: string, accountId: string, sig: string): Promise<boolean> {
  return safeEqual(sig, await hmacHex(secret, `unsubscribe:${accountId}`));
}

/** Signature characters in an add-credits code: 64 bits, short enough to read in an email. */
const ADD_SIG_LENGTH = 16;

const addSig = async (secret: string, accountId: string) => (await hmacHex(secret, `add-credits:${accountId}`)).slice(0, ADD_SIG_LENGTH);

/**
 * The add-credits path for an account (/add/<account>-<signature>), signed so a link can only
 * buy credits for the account it was sent to.
 */
export async function addCreditsPath(secret: string, accountId: string): Promise<string> {
  return `/add/${encodeURIComponent(accountId)}-${await addSig(secret, accountId)}`;
}

/** The account an add-credits code is for, or null when it isn't one we signed. */
export async function addCreditsAccount(secret: string, code: string): Promise<string | null> {
  const cut = code.lastIndexOf('-');
  if (cut <= 0) return null;
  const accountId = code.slice(0, cut);
  return safeEqual(code.slice(cut + 1), await addSig(secret, accountId)) ? accountId : null;
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Links in an email body: full https URLs, and the site's own host written bare ("call4.me/add/..."). */
const linkPattern = (host: string) => new RegExp(`https://[^\\s)<]*[^\\s)<.,!?]|\\b${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/[^\\s)<]*[^\\s)<.,!?])?`, 'g');

/**
 * The email as sent: plain text plus an HTML version, where the unsubscribe link is just
 * the word "unsubscribe" (plain text can't hide a URL behind a word, so it shows it).
 * Links to the site are written without the scheme; the HTML version links them.
 */
export function render(email: DripEmail, unsubscribe: string, host = 'call4.me'): { subject: string; text: string; html: string } {
  const link = (u: string) => `<a href="${u.startsWith('https://') ? u : `https://${u}`}">${u}</a>`;
  const paragraphs = email.body.split(/\n\s*\n/).map((p) => `<p>${esc(p).replace(linkPattern(host), link).replace(/\n/g, '<br>')}</p>`);
  return {
    subject: email.subject,
    text: `${email.body}\n\nunsubscribe: ${unsubscribe}`,
    html: `${paragraphs.join('\n')}\n<p style="font-size:12px;color:#888"><a href="${esc(unsubscribe)}" style="color:#888">unsubscribe</a></p>`,
  };
}

interface Candidate {
  id: string;
  email: string;
  created_at: number;
}

/**
 * Send every due drip email. Claims a step before sending and releases the claim if the
 * send fails, so a retry on the next run sends it once. An address the mail server rejects
 * outright keeps its claim and is opted out of email, since retrying can only bounce again.
 */
export async function runDrip(opts: {
  db: D1Database;
  messenger: Messenger;
  origin: string;
  secret: string;
  start: number;
  limit?: number;
}): Promise<{ sent: number; failed: number }> {
  const t = now();
  const tally = { sent: 0, failed: 0 };
  for (const step of STEPS) {
    const template = await templateFor(opts.db, step);
    const { results } = await opts.db
      .prepare(
        `SELECT id, email, created_at FROM accounts
         WHERE created_at >= ?1 AND created_at <= ?2 AND email_opt_out = 0
           AND email NOT LIKE '%.invalid'
           AND NOT EXISTS (SELECT 1 FROM drip_sends d WHERE d.account_id = accounts.id AND d.step = ?3)
           AND (?5 = 0 OR NOT EXISTS (SELECT 1 FROM calls c WHERE c.account_id = accounts.id))
         ORDER BY created_at LIMIT ?4`,
      )
      .bind(Math.max(opts.start, step.until ? t - step.until : 0), t - step.after, step.id, opts.limit ?? 50, step.onlyWithoutCalls ? 1 : 0)
      .all<Candidate>();
    for (const a of results) {
      const claim = await opts.db.prepare(`INSERT OR IGNORE INTO drip_sends (account_id, step, sent_at) VALUES (?, ?, ?)`).bind(a.id, step.id, t).run();
      if (!claim.meta.changes) continue;
      try {
        const host = new URL(opts.origin).host;
        const email = fill(template, { host, addCredits: `${host}${await addCreditsPath(opts.secret, a.id)}` });
        const { subject, text, html } = render(email, await unsubscribeUrl(opts.origin, opts.secret, a.id), host);
        const tracked = await trackEmailHtml(html, { origin: opts.origin, secret: opts.secret, accountId: a.id, campaign: `drip_${step.id}` });
        await opts.messenger.sendEmail(a.email, subject, text, tracked);
        await recordEvent({ DB: opts.db }, { accountId: a.id, name: 'email_sent', props: { campaign: `drip_${step.id}` } });
        tally.sent++;
      } catch (err) {
        tally.failed++;
        if (isRecipientRejected(err)) {
          // The address doesn't exist: keep the claim and stop emailing it, instead of retrying
          // a send that can only bounce on every run.
          console.warn('drip recipient rejected, not emailing again', step.id, a.id, String(err));
          await opts.db.prepare(`UPDATE accounts SET email_opt_out = 1 WHERE id = ?`).bind(a.id).run();
          continue;
        }
        console.error('drip send failed', step.id, a.id, String(err));
        await opts.db.prepare(`DELETE FROM drip_sends WHERE account_id = ? AND step = ?`).bind(a.id, step.id).run();
      }
    }
  }
  return tally;
}
