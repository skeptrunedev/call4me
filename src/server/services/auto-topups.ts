/**
 * Auto top-up: when an account's balance falls below the threshold it chose, charge its saved card
 * the amount it chose, off session, and credit it. Monthly reloads add credits on a calendar; this
 * adds them when they run low, so an agent mid-task isn't refused a call for its balance.
 *
 * It is on by default: every credits checkout offers it, chosen, on Stripe's page with its terms
 * (checkoutOffer, checkoutParams), and saves the card it was paid with when the buyer leaves it on
 * (checkoutDone). A card is also saved through a setup session (saveCardCheckout, cardSaved). The
 * every-minute cron runs chargeDue: each due account is claimed (as for the low-balance email,
 * services/low-balance.ts), a pending auto_topups row is written, and its id is the Stripe
 * idempotency key, so a run that dies after charging and is retried gets the same PaymentIntent
 * back instead of charging twice. The credit is a ledger 'topup' under ref autotopup:<id>, so the
 * payment notice (services/payments.ts) and any bonus (services/topup-bonuses.ts) see it like any
 * other top-up. The webhook settles a charge whose result came after the run (settle). A declined
 * card turns auto top-up off until a card is saved again, and the user is emailed why. A refund
 * turns it off too: the balance it empties would otherwise charge the refunded card again.
 */
import Stripe from 'stripe';
import { newId, now } from '../lib/ids';
import { errorText } from '../lib/errors';
import { realEmail } from '../lib/auth-options';
import { isRecipientRejected, makeMessenger, type Messenger } from '../lib/messaging';
import { accounts, type Account } from './accounts';
import { recordEvent } from './events';
import { unusedHoldCents, type CallRow } from './call-store';
import { lifetimePromotion, makeStripe, MAX_TOPUP_CENTS, MIN_TOPUP_CENTS, reloadOf, STATEMENT_SUFFIX, TopupError } from './topups';
import { supporters } from './supporters';

/** The threshold's least: below $1 an agent is refused a call before it fires. At most the largest top-up. */
export const MIN_BELOW_CENTS = 100;

/** What it adds, and below which balance, until the user picks their own amounts. */
export const DEFAULT_TERMS = { cents: 2000, belowCents: 500 };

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

export interface AutoTopupTerms {
  cents: number;
  belowCents: number;
}

type Tally = { paid: number; failed: number; pending: number };
type ChargeOpts = { messenger: Messenger; origin: string };

/** Stripe's least card charge. */
const MIN_CHARGE_CENTS = 50;

/** What `cents` costs after a coupon, as Checkout would charge it. */
export function discounted(cents: number, coupon: string | Stripe.Coupon | null | undefined): number {
  if (!coupon || typeof coupon === 'string') return cents;
  const off = coupon.percent_off ? Math.round((cents * coupon.percent_off) / 100) : (coupon.amount_off ?? 0);
  return Math.max(MIN_CHARGE_CENTS, cents - off);
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
/** "$20", "$12.50". */
const short = (cents: number) => dollars(cents).replace(/\.00$/, '');

/** On, with a card that works. */
export const autoTopupOn = (auto: AutoTopup): auto is AutoTopup & AutoTopupTerms => auto.cents !== null && auto.belowCents !== null && auto.card !== null && auto.error === null;

/** autoTopupOn in SQL, on accounts. */
const ON = `(accounts.auto_topup_cents IS NOT NULL AND accounts.auto_topup_payment_method IS NOT NULL AND accounts.auto_topup_error IS NULL)`;

/**
 * What a credits checkout offers an account with these settings (null: a buyer with no account
 * yet), or null when it is already on. Chosen by default, except for a user who turned it off.
 */
export function checkoutOffer(auto: AutoTopup | null): (AutoTopupTerms & { chosen: boolean }) | null {
  if (auto && autoTopupOn(auto)) return null;
  const turnedOff = Boolean(auto && auto.cents === null && auto.belowCents !== null);
  return { cents: auto?.cents ?? DEFAULT_TERMS.cents, belowCents: auto?.belowCents ?? DEFAULT_TERMS.belowCents, chosen: !turnedOff };
}

/** "$20 of credits each time your balance falls below $5" */
export const termsText = (t: AutoTopupTerms) => `${short(t.cents)} of credits each time your balance falls below ${short(t.belowCents)}`;

/** The choice's key among a Checkout session's custom fields. */
const CHOICE_FIELD = 'autotopup';

/**
 * The offer on a credits Checkout session: a choice on Stripe's page, its terms next to the pay
 * button, and the card kept for charges off session (a subscription keeps its card by itself).
 */
export function checkoutParams(offer: AutoTopupTerms & { chosen: boolean }, mode: 'payment' | 'subscription'): Pick<Stripe.Checkout.SessionCreateParams, 'custom_fields' | 'custom_text' | 'payment_method_options'> {
  return {
    custom_fields: [
      {
        key: CHOICE_FIELD,
        type: 'dropdown',
        label: { type: 'custom', custom: 'Auto top-up' },
        dropdown: {
          default_value: offer.chosen ? 'on' : 'off',
          options: [
            { value: 'on', label: `On: add ${short(offer.cents)} when my balance is below ${short(offer.belowCents)}` },
            { value: 'off', label: 'Off' },
          ],
        },
      },
    ],
    custom_text: {
      submit: {
        message: `With auto top-up on, call4me charges this card for ${termsText(offer)}, at most ${MAX_PER_DAY} times a day, until you turn it off in your account.`,
      },
    },
    ...(mode === 'payment' ? { payment_method_options: { card: { setup_future_usage: 'off_session' as const }, link: { setup_future_usage: 'off_session' as const } } } : {}),
  };
}

/** "visa 4242" */
const cardName = (pm: Stripe.PaymentMethod) => (pm.card ? `${pm.card.brand} ${pm.card.last4}` : pm.type);

/**
 * Due at `?1`: on, with a card, metered, not failed, not claimed, under its threshold, past the
 * gap since its last charge and under the day's cap. A pending charge (a run that died) is due
 * again so it's finished with its own idempotency key.
 */
const DUE = `${ON}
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

/** The account's auto top-up settings, from our own records (no Stripe call). */
export async function autoTopupOf(db: D1Database, accountId: string): Promise<AutoTopup> {
  const row = await db
    .prepare(`SELECT auto_topup_cents AS cents, auto_topup_below_cents AS belowCents, auto_topup_card AS card, auto_topup_error AS error FROM accounts WHERE id = ?`)
    .bind(accountId)
    .first<AutoTopup>();
  return row ?? { cents: null, belowCents: null, card: null, error: null };
}

/** The same settings when the Account row already carries them (no extra query). */
export function autoTopupOfAccount(account: Account): AutoTopup {
  return {
    cents: account.auto_topup_cents ?? null,
    belowCents: account.auto_topup_below_cents ?? null,
    card: account.auto_topup_card ?? null,
    error: account.auto_topup_error ?? null,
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

  /**
   * Credits held for the account's live calls that they haven't used. Most come back when the calls
   * end, so the cron counts them as balance: a 30 minute hold on a $10 balance isn't $7.50 spent.
   */
  async function unusedHolds(accountId: string, at: number): Promise<number> {
    const { results } = await db
      .prepare(`SELECT hold_cents, answered_at, hold_seconds, hold_since, price_cents FROM calls WHERE account_id = ? AND status IN ('queued', 'dialing', 'in_progress') AND hold_cents > 0`)
      .bind(accountId)
      .all<Pick<CallRow, 'answered_at' | 'hold_seconds' | 'hold_since' | 'price_cents'> & { hold_cents: number }>();
    // Not answered, or answered a moment ago (its session has yet to publish its price): nothing used.
    return results.reduce((sum, c) => sum + (c.answered_at === null || c.price_cents === null ? c.hold_cents : unusedHoldCents(c, at, c.price_cents)), 0);
  }

  async function off(accountId: string): Promise<void> {
    await db.prepare(`UPDATE accounts SET auto_topup_cents = NULL WHERE id = ?`).bind(accountId).run();
  }

  /** Credit a succeeded charge once, and mark it paid. */
  async function paid(id: string, accountId: string, paymentIntentId: string): Promise<void> {
    await db.prepare(`UPDATE auto_topups SET status = 'paid', payment_intent_id = ? WHERE id = ? AND status = 'pending'`).bind(paymentIntentId, id).run();
    const row = await db.prepare(`SELECT cents FROM auto_topups WHERE id = ? AND account_id = ?`).bind(id, accountId).first<{ cents: number }>();
    if (row) {
      await ledger.post(accountId, row.cents, 'topup', `autotopup:${id}`, 'card, auto top-up');
      await recordEvent({ DB: db }, { accountId, name: 'auto_topup_charged', surface: 'auto', props: { auto_topup_id: id, cents: row.cents } });
    }
  }

  /** A declined charge: record it, and turn auto top-up off until a card is saved again. Returns true the first time. */
  async function failed(id: string, accountId: string, error: string, paymentIntentId: string | null): Promise<boolean> {
    const r = await db.prepare(`UPDATE auto_topups SET status = 'failed', error = ?, payment_intent_id = COALESCE(?, payment_intent_id) WHERE id = ? AND status = 'pending'`).bind(error, paymentIntentId, id).run();
    await db.prepare(`UPDATE accounts SET auto_topup_error = ? WHERE id = ?`).bind(error, accountId).run();
    if ((r.meta.changes ?? 0) > 0) await recordEvent({ DB: db }, { accountId, name: 'auto_topup_failed', surface: 'auto', props: { auto_topup_id: id } });
    return (r.meta.changes ?? 0) > 0;
  }

  /** Claim and charge one account if it's due. Null when it wasn't (or another run has it). */
  async function chargeOne(accountId: string, opts: ChargeOpts, at: number): Promise<keyof Tally | null> {
    const until = at + CLAIM_MS;
    const claim = await db.prepare(`UPDATE accounts SET auto_topup_claim_until = ?2 WHERE id = ?3 AND ${DUE}`).bind(at, until, accountId).run();
    if (!claim.meta.changes) return null;
    try {
      const a = await db
        .prepare(`SELECT stripe_customer_id AS customer, COALESCE(auto_topup_customer_id, stripe_customer_id) AS cardCustomer, email, auto_topup_cents AS cents, auto_topup_payment_method AS pm FROM accounts WHERE id = ?`)
        .bind(accountId)
        .first<{ customer: string | null; cardCustomer: string | null; email: string; cents: number; pm: string }>();
      if (!a?.customer || !a.cardCustomer) return null;
      const pending = await db.prepare(`SELECT id, cents, charged_cents FROM auto_topups WHERE account_id = ? AND status = 'pending'`).bind(accountId).first<{ id: string; cents: number; charged_cents: number }>();
      const id = pending?.id ?? newId();
      const cents = pending?.cents ?? a.cents;
      // The customer's lifetime discount, as on every other top-up: they pay less, and get the full credits.
      const charged = pending?.charged_cents ?? discounted(cents, (await lifetimePromotion(stripe, a.customer))?.promotion.coupon);
      if (!pending) await db.prepare(`INSERT INTO auto_topups (id, account_id, cents, charged_cents, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`).bind(id, accountId, cents, charged, at).run();
      let pi: Stripe.PaymentIntent;
      try {
        pi = await stripe.paymentIntents.create(
          {
            amount: charged,
            currency: 'usd',
            customer: a.cardCustomer,
            payment_method: a.pm,
            off_session: true,
            confirm: true,
            statement_descriptor_suffix: STATEMENT_SUFFIX,
            description: `call4me credits, auto top-up (${dollars(cents)})`,
            metadata: { app: 'callbay', kind: METADATA_KIND, auto_topup_id: id, account_id: accountId, credit_cents: String(cents) },
          },
          { idempotencyKey: `autotopup:${id}` },
        );
      } catch (err) {
        // The pending charge was first tried with another card: drop it and start over next run.
        if (err instanceof Stripe.errors.StripeIdempotencyError) {
          await db.prepare(`UPDATE auto_topups SET status = 'failed', error = 'superseded' WHERE id = ? AND status = 'pending'`).bind(id).run();
          return 'pending';
        }
        if (!(err instanceof Stripe.errors.StripeCardError)) throw err;
        const message = err.message || 'card declined';
        if (!(await failed(id, accountId, message, err.payment_intent?.id ?? null))) return null;
        const { subject, text } = autoTopupFailedEmail({ cents, error: message }, `${opts.origin}/account#auto-topup`);
        await opts.messenger.sendEmail(a.email, subject, text).catch((e) => console.error('auto top-up failure email', accountId, isRecipientRejected(e) ? 'rejected' : errorText(e)));
        return 'failed';
      }
      if (pi.status === 'succeeded') {
        await paid(id, accountId, pi.id);
        return 'paid';
      }
      if (pi.status === 'processing') {
        await db.prepare(`UPDATE auto_topups SET payment_intent_id = ? WHERE id = ?`).bind(pi.id, id).run();
        return 'pending'; // the webhook settles it
      }
      // requires_action (the bank wants the cardholder present) or another dead end off session.
      await stripe.paymentIntents.cancel(pi.id).catch(() => undefined);
      return (await failed(id, accountId, `the bank wants you to confirm the payment (${pi.status.replace(/_/g, ' ')})`, pi.id)) ? 'failed' : null;
    } catch (err) {
      console.error('auto top-up failed', accountId, errorText(err));
      return 'pending';
    } finally {
      await db.prepare(`UPDATE accounts SET auto_topup_claim_until = NULL WHERE id = ? AND auto_topup_claim_until = ?`).bind(accountId, until).run();
    }
  }

  return {
    get: (accountId: string) => autoTopupOf(db, accountId),

    /** Turn it on (or change it). The caller saves a card first when there is none. */
    async set(accountId: string, cents: number, belowCents: number): Promise<void> {
      if (cents < MIN_TOPUP_CENTS || cents > MAX_TOPUP_CENTS) throw new TopupError(`top up between $${MIN_TOPUP_CENTS / 100} and $${MAX_TOPUP_CENTS / 100}`);
      await db.prepare(`UPDATE accounts SET auto_topup_cents = ?, auto_topup_below_cents = ? WHERE id = ?`).bind(cents, belowCents, accountId).run();
    },

    off,

    /**
     * Remove every payment method the account's Stripe customer keeps (cards and Link alike) and
     * turn auto top-up off with them, for a customer who asks us to forget their card. Refused
     * while something still charges one: auto top-up, a monthly reload or a supporter subscription.
     * Returns what it removed, as "visa 4242" or "link".
     */
    async forgetCards(accountId: string): Promise<string[]> {
      const row = await db
        .prepare(`SELECT stripe_customer_id AS customer, auto_topup_customer_id AS cardCustomer, auto_topup_payment_method AS pm, ${ON} AS autoOn FROM accounts WHERE id = ?`)
        .bind(accountId)
        .first<{ customer: string | null; cardCustomer: string | null; pm: string | null; autoOn: number }>();
      if (!row) throw new TopupError('no such account');
      if (row.autoOn) throw new TopupError('auto top-up is on: turn it off first');
      if (await reloadOf(db, accountId)) throw new TopupError('a monthly reload is live: cancel it first');
      if (await supporters(db, stripe, {}).isSupporter(accountId)) throw new TopupError('a supporter subscription is live: cancel it first');
      // One page holds them all (a customer keeps a handful), and it's read before detaching so the
      // list isn't paged while it shrinks.
      const kept = row.customer ? (await stripe.customers.listPaymentMethods(row.customer, { limit: 100 })).data : [];
      // Auto top-up's card can sit on another customer: the one of a checkout this account claimed.
      if (row.pm && row.cardCustomer && row.cardCustomer !== row.customer) {
        const pm = await stripe.paymentMethods.retrieve(row.pm);
        if (pm.customer) kept.push(pm);
      }
      for (const pm of kept) await stripe.paymentMethods.detach(pm.id);
      await db
        .prepare(`UPDATE accounts SET auto_topup_cents = NULL, auto_topup_payment_method = NULL, auto_topup_card = NULL, auto_topup_customer_id = NULL WHERE id = ?`)
        .bind(accountId)
        .run();
      return kept.map(cardName);
    },

    /**
     * A credits checkout went through (session expanded with its payment method): turn auto top-up
     * on with the terms it offered when the buyer left it chosen, on the card they paid with. Only
     * the first time, as the welcome page looks at the same checkout again on every load, and never
     * over settings that already work. A payment method Stripe can't keep for later leaves it off.
     */
    async checkoutDone(session: Stripe.Checkout.Session, topupId: string, accountId: string): Promise<void> {
      const choice = session.custom_fields?.find((f) => f.key === CHOICE_FIELD)?.dropdown?.value;
      if (!choice) return;
      const source = session.mode === 'subscription' ? (session.subscription as Stripe.Subscription | null)?.default_payment_method : (session.payment_intent as Stripe.PaymentIntent | null)?.payment_method;
      const pm = source && typeof source === 'object' ? source : null;
      const customer = typeof pm?.customer === 'string' ? pm.customer : pm?.customer?.id;
      const kept = pm && customer && (pm.type === 'card' || pm.type === 'link');
      if (choice === 'on' && !kept) console.warn('auto top-up chosen, payment method not kept', accountId, pm?.type ?? 'none');
      await db.batch([
        ...(choice === 'on' && kept
          ? [
              db
                .prepare(
                  `UPDATE accounts SET auto_topup_cents = t.auto_topup_cents, auto_topup_below_cents = t.auto_topup_below_cents,
                     auto_topup_payment_method = ?1, auto_topup_card = ?2, auto_topup_customer_id = ?3, auto_topup_error = NULL
                   FROM topups t WHERE t.id = ?4 AND t.auto_topup_cents IS NOT NULL AND t.auto_topup_choice IS NULL AND accounts.id = ?5 AND NOT ${ON}`,
                )
                .bind(pm.id, cardName(pm), customer, topupId, accountId),
            ]
          : []),
        db.prepare(`UPDATE topups SET auto_topup_choice = ? WHERE id = ? AND auto_topup_choice IS NULL`).bind(choice, topupId),
      ]);
    },

    /** One account's working settings moved onto another that has none, card included, for a claimed checkout. Run before `fromId` goes. */
    moveStatement: (fromId: string, toId: string): D1PreparedStatement =>
      db
        .prepare(
          `UPDATE accounts SET auto_topup_cents = f.auto_topup_cents, auto_topup_below_cents = f.auto_topup_below_cents, auto_topup_payment_method = f.auto_topup_payment_method,
             auto_topup_card = f.auto_topup_card, auto_topup_customer_id = COALESCE(f.auto_topup_customer_id, f.stripe_customer_id), auto_topup_error = NULL
           FROM accounts f WHERE f.id = ?1 AND f.auto_topup_cents IS NOT NULL AND f.auto_topup_payment_method IS NOT NULL AND f.auto_topup_error IS NULL AND accounts.id = ?2 AND NOT ${ON}`,
        )
        .bind(fromId, toId),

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
      const customer = typeof session.customer === 'string' ? session.customer : (session.customer?.id ?? null);
      await db.prepare(`UPDATE accounts SET auto_topup_payment_method = ?, auto_topup_card = ?, auto_topup_customer_id = ?, auto_topup_error = NULL WHERE id = ?`).bind(pm.id, cardName(pm), customer, owner).run();
      await recordEvent({ DB: db }, { accountId: owner, name: 'auto_topup_card_saved', surface: 'web' });
      return true;
    },

    /**
     * Charge every account that's due. Returns what happened. A charge Stripe can't answer for
     * (network, a 500) stays pending and is retried next run under the same idempotency key.
     */
    async chargeDue(opts: ChargeOpts, at = now()): Promise<Tally> {
      const tally = { paid: 0, failed: 0, pending: 0 };
      const { results } = await db
        .prepare(
          `SELECT id, auto_topup_below_cents AS below, (SELECT CAST(COALESCE(SUM(amount_cents), 0) AS BIGINT) FROM ledger WHERE ledger.account_id = accounts.id) AS balance,
             EXISTS (SELECT 1 FROM auto_topups t WHERE t.account_id = accounts.id AND t.status = 'pending') AS pending
           FROM accounts WHERE ${DUE}`,
        )
        .bind(at)
        .all<{ id: string; below: number; balance: number; pending: number }>();
      for (const { id, below, balance, pending } of results) {
        // Under the threshold only for credits held by calls that haven't used them. A charge already begun is finished regardless.
        if (!pending && balance + (await unusedHolds(id, at)) >= below) continue;
        const r = await chargeOne(id, opts, at);
        if (r) tally[r]++;
      }
      return tally;
    },

    /**
     * Charge one account now if it's due, for a call about to be refused for its balance (an
     * outgoing call, or a caller ringing its number), so it can go ahead. True when credits landed.
     */
    async chargeNow(accountId: string, opts: ChargeOpts, at = now()): Promise<boolean> {
      return (await chargeOne(accountId, opts, at)) === 'paid';
    },

    /** A PaymentIntent event: settles an auto top-up whose result came after its run. False when it isn't one. */
    async settle(pi: Stripe.PaymentIntent): Promise<boolean> {
      const m = pi.metadata ?? {};
      if (m.app !== 'callbay' || m.kind !== METADATA_KIND || !m.auto_topup_id || !m.account_id) return false;
      if (pi.status === 'succeeded') await paid(m.auto_topup_id, m.account_id, pi.id);
      else if (pi.status === 'requires_payment_method' || pi.status === 'canceled') await failed(m.auto_topup_id, m.account_id, pi.last_payment_error?.message ?? 'card declined', pi.id);
      return true;
    },

    /**
     * What an auto top-up's PaymentIntent credited (more than it charged when a discount applied),
     * for services/topups.ts to take back on a refund or dispute; 0 when it credited nothing yet.
     * Null when the PaymentIntent isn't one.
     */
    async credited(pi: Stripe.PaymentIntent): Promise<{ accountId: string; cents: number; key: string; markRefunded: () => Promise<void> } | null> {
      const m = pi.metadata ?? {};
      if (m.app !== 'callbay' || m.kind !== METADATA_KIND || !m.auto_topup_id || !m.account_id) return null;
      const id = m.auto_topup_id;
      const credit = await db.prepare(`SELECT amount_cents FROM ledger WHERE ref = ?`).bind(`autotopup:${id}`).first<{ amount_cents: number }>();
      return {
        accountId: m.account_id,
        cents: credit?.amount_cents ?? 0,
        key: `autotopup:${id}`,
        markRefunded: async () => void (await db.prepare(`UPDATE auto_topups SET status = 'refunded' WHERE id = ?`).bind(id).run()),
      };
    },
  };
}

/** The cron's entry point. */
export async function chargeAutoTopups(env: Env, messenger: Messenger = makeMessenger(env)) {
  return autoTopups(env.DB, makeStripe(env.STRIPE_SECRET_KEY)).chargeDue({ messenger, origin: `https://${env.CANONICAL_HOST}` });
}

/** chargeNow for a call about to be refused; never throws, so the refusal still goes out if it fails. */
export async function topUpNow(env: Env, accountId: string): Promise<boolean> {
  return autoTopups(env.DB, makeStripe(env.STRIPE_SECRET_KEY))
    .chargeNow(accountId, { messenger: makeMessenger(env), origin: `https://${env.CANONICAL_HOST}` })
    .catch((err) => (console.error('auto top-up at refusal failed', accountId, errorText(err)), false));
}
