/**
 * Auto top-up: when an account's balance falls below the threshold it chose, charge its saved card
 * the amount it chose, off session, and credit it. Monthly reloads add credits on a calendar; this
 * adds them when they run low, so an agent mid-task isn't refused a call for its balance.
 *
 * The card is saved through a Stripe Checkout setup session (saveCardCheckout, cardSaved). The
 * every-minute cron runs chargeDue: each due account is claimed (as for the low-balance email,
 * services/low-balance.ts), a pending auto_topups row is written, and its id is the Stripe
 * idempotency key, so a run that dies after charging and is retried gets the same PaymentIntent
 * back instead of charging twice. The credit is a ledger 'topup' under ref autotopup:<id>, so the
 * payment notice (services/payments.ts) and any bonus (services/topup-bonuses.ts) see it like any
 * other top-up. The webhook settles a charge whose result came after the run (settle). A declined
 * card turns auto top-up off until a card is saved again, and the user is emailed why.
 */
import Stripe from 'stripe';
import { newId, now } from '../lib/ids';
import { errorText } from '../lib/errors';
import { realEmail } from '../lib/auth-options';
import { isRecipientRejected, makeMessenger, type Messenger } from '../lib/messaging';
import { accounts, type Account } from './accounts';
import { makeStripe, MAX_TOPUP_CENTS, MIN_TOPUP_CENTS, STATEMENT_SUFFIX, TopupError } from './topups';

/** The threshold's least: below $1 an agent is refused a call before it fires. At most the largest top-up. */
export const MIN_BELOW_CENTS = 100;

/** A runaway guard: at most this many charges a day, and a pause between them for held credits to settle. */
export const MAX_PER_DAY = 5;
const GAP_MS = 2 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** How long a charge keeps its claim on the account. */
const CLAIM_MS = 2 * 60_000;

const METADATA_KIND = 'auto_topup';
const CARD_KIND = 'auto_topup_card';

export interface AutoTopup {
  /** What each charge adds; null while it's off. */
  cents: number | null;
  belowCents: number | null;
  /** "visa 4242", once a card is saved. */
  card: string | null;
  /** Why the last charge failed, which turned it off; null when it's working. */
  error: string | null;
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/**
 * Due at `?1`: on, with a card, metered, not failed, not claimed, under its threshold, past the
 * gap since its last charge and under the day's cap. A pending charge (a run that died) is due
 * again so it's finished with its own idempotency key.
 */
const DUE = `accounts.auto_topup_cents IS NOT NULL AND accounts.auto_topup_payment_method IS NOT NULL AND accounts.auto_topup_error IS NULL
  AND accounts.unmetered = 0
  AND (accounts.auto_topup_claim_until IS NULL OR accounts.auto_topup_claim_until <= ?1)
  AND (SELECT COALESCE(SUM(amount_cents), 0) FROM ledger WHERE ledger.account_id = accounts.id) < accounts.auto_topup_below_cents
  AND NOT EXISTS (SELECT 1 FROM auto_topups t WHERE t.account_id = accounts.id AND t.status = 'paid' AND t.created_at > ?1 - ${GAP_MS})
  AND (SELECT COUNT(*) FROM auto_topups t WHERE t.account_id = accounts.id AND t.status IN ('paid', 'pending') AND t.created_at > ?1 - ${DAY_MS}) < ${MAX_PER_DAY}`;

export function parseBelowCents(input: string | undefined): number {
  const n = Number(String(input ?? '').replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n)) throw new TopupError('enter a balance in dollars');
  const cents = Math.round(n * 100);
  if (cents < MIN_BELOW_CENTS) throw new TopupError(`top up when the balance falls below at least $${MIN_BELOW_CENTS / 100}`);
  if (cents > MAX_TOPUP_CENTS) throw new TopupError(`the most the threshold can be is $${MAX_TOPUP_CENTS / 100}`);
  return cents;
}

export function autoTopupFailedEmail(t: { cents: number; error: string }, link: string): { subject: string; text: string } {
  return {
    subject: 'call4me auto top-up failed',
    text: `call4me tried to add ${dollars(t.cents)} to your balance and your card was declined: ${t.error}\n\nAuto top-up is off until you save a card again: ${link}`,
  };
}

export function autoTopups(db: D1Database, stripe: Stripe) {
  const ledger = accounts(db);

  async function customerFor(account: Account): Promise<string> {
    const row = await db.prepare(`SELECT stripe_customer_id FROM accounts WHERE id = ?`).bind(account.id).first<{ stripe_customer_id: string | null }>();
    if (row?.stripe_customer_id) return row.stripe_customer_id;
    const email = realEmail(account.email) ?? undefined;
    const customer = await stripe.customers.create({ email, metadata: { app: 'callbay', account_id: account.id } });
    await db.prepare(`UPDATE accounts SET stripe_customer_id = COALESCE(stripe_customer_id, ?) WHERE id = ?`).bind(customer.id, account.id).run();
    // Another request may have attached one first; use whichever won.
    return (await db.prepare(`SELECT stripe_customer_id FROM accounts WHERE id = ?`).bind(account.id).first<{ stripe_customer_id: string }>())!.stripe_customer_id;
  }

  /** Credit a succeeded charge once, and mark it paid. */
  async function paid(id: string, accountId: string, cents: number, paymentIntentId: string): Promise<void> {
    await db.prepare(`UPDATE auto_topups SET status = 'paid', payment_intent_id = ? WHERE id = ? AND status = 'pending'`).bind(paymentIntentId, id).run();
    await ledger.post(accountId, cents, 'topup', `autotopup:${id}`, 'card, auto top-up');
  }

  /** A declined charge: record it, and turn auto top-up off until a card is saved again. Returns true the first time. */
  async function failed(id: string, accountId: string, error: string, paymentIntentId: string | null): Promise<boolean> {
    const r = await db.prepare(`UPDATE auto_topups SET status = 'failed', error = ?, payment_intent_id = COALESCE(?, payment_intent_id) WHERE id = ? AND status = 'pending'`).bind(error, paymentIntentId, id).run();
    await db.prepare(`UPDATE accounts SET auto_topup_error = ? WHERE id = ?`).bind(error, accountId).run();
    return (r.meta.changes ?? 0) > 0;
  }

  return {
    async get(accountId: string): Promise<AutoTopup> {
      const row = await db
        .prepare(`SELECT auto_topup_cents AS cents, auto_topup_below_cents AS belowCents, auto_topup_card AS card, auto_topup_error AS error FROM accounts WHERE id = ?`)
        .bind(accountId)
        .first<AutoTopup>();
      return row ?? { cents: null, belowCents: null, card: null, error: null };
    },

    /** Turn it on (or change it). The caller saves a card first when there is none. */
    async set(accountId: string, cents: number, belowCents: number): Promise<void> {
      if (cents < MIN_TOPUP_CENTS || cents > MAX_TOPUP_CENTS) throw new TopupError(`top up between $${MIN_TOPUP_CENTS / 100} and $${MAX_TOPUP_CENTS / 100}`);
      await db.prepare(`UPDATE accounts SET auto_topup_cents = ?, auto_topup_below_cents = ? WHERE id = ?`).bind(cents, belowCents, accountId).run();
    },

    async off(accountId: string): Promise<void> {
      await db.prepare(`UPDATE accounts SET auto_topup_cents = NULL WHERE id = ?`).bind(accountId).run();
    },

    /** A Checkout setup session that saves a card for auto top-up; cardSaved finishes it. */
    async saveCardCheckout(account: Account, origin: string): Promise<string> {
      const session = await stripe.checkout.sessions.create({
        mode: 'setup',
        customer: await customerFor(account),
        currency: 'usd',
        payment_method_types: ['card'],
        success_url: `${origin}/account/auto-topup/saved?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/account#auto-topup`,
        metadata: { app: 'callbay', kind: CARD_KIND, account_id: account.id },
        setup_intent_data: { metadata: { app: 'callbay', kind: CARD_KIND, account_id: account.id } },
      });
      return session.url!;
    },

    /**
     * Save the card from a completed setup session, from the success page or the webhook. Only the
     * account the session was made for gets it. Clears a past failure, which turns it back on.
     */
    async cardSaved(sessionId: string, accountId?: string): Promise<boolean> {
      const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['setup_intent.payment_method'] });
      const owner = session.metadata?.account_id;
      if (session.metadata?.kind !== CARD_KIND || session.status !== 'complete' || !owner || (accountId && accountId !== owner)) return false;
      const intent = session.setup_intent as Stripe.SetupIntent | null;
      const pm = intent?.payment_method as Stripe.PaymentMethod | null;
      if (!pm) return false;
      const card = pm.card ? `${pm.card.brand} ${pm.card.last4}` : pm.type;
      await db.prepare(`UPDATE accounts SET auto_topup_payment_method = ?, auto_topup_card = ?, auto_topup_error = NULL WHERE id = ?`).bind(pm.id, card, owner).run();
      return true;
    },

    /**
     * Charge every account that's due. Returns what happened. A charge Stripe can't answer for
     * (network, a 500) stays pending and is retried next run under the same idempotency key.
     */
    async chargeDue(opts: { messenger: Messenger; origin: string }, at = now()): Promise<{ paid: number; failed: number; pending: number }> {
      const tally = { paid: 0, failed: 0, pending: 0 };
      const { results } = await db
        .prepare(`SELECT id, stripe_customer_id, email, auto_topup_cents AS cents, auto_topup_payment_method AS pm FROM accounts WHERE ${DUE}`)
        .bind(at)
        .all<{ id: string; stripe_customer_id: string | null; email: string; cents: number; pm: string }>();
      for (const a of results) {
        const until = at + CLAIM_MS;
        const claim = await db.prepare(`UPDATE accounts SET auto_topup_claim_until = ?2 WHERE id = ?3 AND ${DUE}`).bind(at, until, a.id).run();
        if (!claim.meta.changes || !a.stripe_customer_id) continue;
        try {
          const pending = await db.prepare(`SELECT id, cents FROM auto_topups WHERE account_id = ? AND status = 'pending'`).bind(a.id).first<{ id: string; cents: number }>();
          const id = pending?.id ?? newId();
          const cents = pending?.cents ?? a.cents;
          if (!pending) await db.prepare(`INSERT INTO auto_topups (id, account_id, cents, status, created_at) VALUES (?, ?, ?, 'pending', ?)`).bind(id, a.id, cents, at).run();
          let pi: Stripe.PaymentIntent;
          try {
            pi = await stripe.paymentIntents.create(
              {
                amount: cents,
                currency: 'usd',
                customer: a.stripe_customer_id,
                payment_method: a.pm,
                off_session: true,
                confirm: true,
                statement_descriptor_suffix: STATEMENT_SUFFIX,
                description: 'call4me credits, auto top-up',
                metadata: { app: 'callbay', kind: METADATA_KIND, auto_topup_id: id, account_id: a.id },
              },
              { idempotencyKey: `autotopup:${id}` },
            );
          } catch (err) {
            // The pending charge was first tried with another card or amount: drop it and start over next run.
            if (err instanceof Stripe.errors.StripeIdempotencyError) {
              await db.prepare(`UPDATE auto_topups SET status = 'failed', error = ? WHERE id = ? AND status = 'pending'`).bind('superseded', id).run();
              tally.pending++;
              continue;
            }
            if (!(err instanceof Stripe.errors.StripeCardError)) throw err;
            const message = err.message || 'card declined';
            if (await failed(id, a.id, message, err.payment_intent?.id ?? null)) {
              tally.failed++;
              const { subject, text } = autoTopupFailedEmail({ cents, error: message }, `${opts.origin}/account#auto-topup`);
              await opts.messenger.sendEmail(a.email, subject, text).catch((e) => console.error('auto top-up failure email', a.id, isRecipientRejected(e) ? 'rejected' : errorText(e)));
            }
            continue;
          }
          if (pi.status === 'succeeded') {
            await paid(id, a.id, cents, pi.id);
            tally.paid++;
          } else if (pi.status === 'processing') {
            await db.prepare(`UPDATE auto_topups SET payment_intent_id = ? WHERE id = ?`).bind(pi.id, id).run();
            tally.pending++; // the webhook settles it
          } else {
            // requires_action (the bank wants the cardholder present) or another dead end off session.
            if (await failed(id, a.id, `the card needs you to confirm the payment (${pi.status.replace(/_/g, ' ')})`, pi.id)) tally.failed++;
            await stripe.paymentIntents.cancel(pi.id).catch(() => undefined);
          }
        } catch (err) {
          console.error('auto top-up failed', a.id, errorText(err));
          tally.pending++;
        } finally {
          await db.prepare(`UPDATE accounts SET auto_topup_claim_until = NULL WHERE id = ? AND auto_topup_claim_until = ?`).bind(a.id, until).run();
        }
      }
      return tally;
    },

    /** A PaymentIntent event: settles an auto top-up whose result came after its run. False when it isn't one. */
    async settle(pi: Stripe.PaymentIntent): Promise<boolean> {
      const m = pi.metadata ?? {};
      if (m.app !== 'callbay' || m.kind !== METADATA_KIND || !m.auto_topup_id || !m.account_id) return false;
      if (pi.status === 'succeeded') await paid(m.auto_topup_id, m.account_id, pi.amount, pi.id);
      else if (pi.status === 'requires_payment_method' || pi.status === 'canceled') await failed(m.auto_topup_id, m.account_id, pi.last_payment_error?.message ?? 'card declined', pi.id);
      return true;
    },

    /** A refunded auto top-up takes its credits back. False when the PaymentIntent isn't one. */
    async refunded(pi: Stripe.PaymentIntent): Promise<boolean> {
      const m = pi.metadata ?? {};
      if (m.app !== 'callbay' || m.kind !== METADATA_KIND || !m.auto_topup_id || !m.account_id) return false;
      await db.prepare(`UPDATE auto_topups SET status = 'refunded' WHERE id = ?`).bind(m.auto_topup_id).run();
      await ledger.post(m.account_id, -pi.amount, 'refund', `refund:autotopup:${m.auto_topup_id}`, 'card refund, auto top-up');
      return true;
    },
  };
}

/** The cron's entry point. */
export async function chargeAutoTopups(env: Env, messenger: Messenger = makeMessenger(env)) {
  return autoTopups(env.DB, makeStripe(env.STRIPE_SECRET_KEY)).chargeDue({ messenger, origin: `https://${env.CANONICAL_HOST}` });
}
