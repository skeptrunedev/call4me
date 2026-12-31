import Stripe from 'stripe';
import { newId, now } from '../lib/ids';
import { accounts, type Account } from './accounts';
import { realEmail } from '../lib/auth-options';
import type { Visitor } from './analytics';
import { attachRedditVisit } from '../lib/reddit';
import { autoTopupOf, autoTopups, checkoutOffer, checkoutParams } from './auto-topups';
import { recordEvent } from './events';

export const MIN_TOPUP_CENTS = 1000;
/** "Add funds" sells credits in $10 units; the buyer picks how many on Stripe's page. */
export const UNIT_CENTS = 1000;
export const MAX_TOPUP_CENTS = 50_000;

export function makeStripe(secretKey: string): Stripe {
  return new Stripe(secretKey, { httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 2, timeout: 30_000 });
}

export class TopupError extends Error {}

export function parseAmountCents(input: string | number | undefined): number {
  const n = typeof input === 'number' ? input : Number(String(input ?? '').replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n)) throw new TopupError('enter an amount in dollars');
  const cents = Math.round(n * 100);
  if (cents < MIN_TOPUP_CENTS) throw new TopupError(`the minimum is $${MIN_TOPUP_CENTS / 100}`);
  if (cents > MAX_TOPUP_CENTS) throw new TopupError(`the maximum is $${MAX_TOPUP_CENTS / 100} at a time`);
  return cents;
}

interface TopupRow {
  id: string;
  account_id: string | null;
  email: string | null;
  amount_cents: number;
  monthly: number;
  status: 'pending' | 'paid' | 'refunded';
  key_revealed: number;
  ga_client_id: string | null;
  ga_session_id: string | null;
  meta_fbp: string | null;
  meta_fbc: string | null;
  meta_ip: string | null;
  meta_user_agent: string | null;
  /** The checkout browser's first touch, as JSON (lib/first-touch.ts). */
  first_touch: string | null;
  reddit_visit_id: string | null;
}

export interface Reload {
  /** What all of the account's live monthly reloads add each month. */
  cents: number;
  /** The least healthy of their statuses ('past_due' over 'active'). */
  status: string;
  /** The next one to renew. */
  renewsAt: number | null;
  /** How many subscriptions make it up: one, unless two paying accounts were merged. */
  count: number;
}

/** Reloads still billing: not cancelled and not expired before their first payment. */
const LIVE_RELOAD = `status NOT IN ('canceled', 'incomplete_expired')`;

/**
 * What claim() does with the rows of every table that points at an account, so the checkout's
 * account it deletes has nothing left pointing at it. Tables added after claim() was written
 * were missed: every new account gets a signup_notices row from the cron, and a purchase records
 * meta_conversions, so the delete failed its foreign key, the whole claim rolled back, and a buyer
 * who paid signed out and then signed in with Google got an error page while the $10 stayed
 * behind (Dec 22). test/claim.test.ts fails on any table missing here.
 */
export const CLAIM_TABLES = {
  /** They follow the purchase to the account that claims it. */
  move: ['ledger', 'topups', 'reloads', 'reddit_visits', 'reddit_conversions', 'meta_conversions', 'topup_bonus_grants'],
  /** One row per account (and step): the claiming account keeps its own where it has one. */
  merge: ['drip_sends', 'topup_bonuses'],
  /** About the checkout's account alone. */
  drop: ['key_resets', 'profiles', 'signup_notices', 'email_unsubscribe_tokens'],
  /** Only an account in use has these (a call, a number, a schedule, a subscription), and such an account is not claimed. */
  refuse: ['calls', 'numbers', 'verified_numbers', 'scheduled_calls', 'sms_consent_events', 'supporters', 'call_webhooks', 'webhook_mcp_grants'],
} as const;

const PRODUCT = { name: 'call4me credits', description: 'Prepaid credits for phone calls your AI agent places.' };
/**
 * What a credits charge says on the buyer's card statement. The Stripe account is shared with
 * other apps, so its own descriptor (SKEPTRUNE.COM) names none of them, and a buyer who didn't
 * recognize two top-ups asked whether they were fraud. A one-time card payment takes a suffix to
 * the account's prefix ("SKEPTRUNE* CALL4ME"); a subscription's charges take the whole descriptor
 * from its product's statement_descriptor instead (checked on test charges), and may not use '*'.
 */
export const STATEMENT_SUFFIX = 'CALL4ME';
export const RELOAD_STATEMENT_DESCRIPTOR = 'SKEPTRUNE CALL4ME';
const PRODUCT_KEY = 'credits_product_id';
const PROMOTION_ERROR = 'this discount code cannot be used for this purchase. you can add credits at call4.me.';

/** Where a subscription's invoices land: the account it was bought for. */
const subscriptionOf = (invoice: Stripe.Invoice): string | null => {
  const sub = invoice.parent?.subscription_details?.subscription;
  return typeof sub === 'string' ? sub : (sub?.id ?? null);
};

/** The account's live monthly reloads together, from our own records (no Stripe call). */
export async function reloadOf(db: D1Database, accountId: string): Promise<Reload | null> {
  const { results } = await db
    .prepare(`SELECT cents, status, renews_at FROM reloads WHERE account_id = ? AND cents > 0 AND status IS NOT NULL AND ${LIVE_RELOAD} ORDER BY renews_at`)
    .bind(accountId)
    .all<{ cents: number; status: string; renews_at: number | null }>();
  if (!results.length) return null;
  return {
    cents: results.reduce((sum, r) => sum + r.cents, 0),
    status: results.find((r) => r.status !== 'active')?.status ?? 'active',
    renewsAt: results.find((r) => r.renews_at)?.renews_at ?? null,
    count: results.length,
  };
}

/**
 * A lifetime discount given to one customer (a forever coupon behind a code restricted to them):
 * it applies to every top-up, auto top-ups included, without them entering the code.
 */
export async function lifetimePromotion(stripe: Stripe, customer: string): Promise<Stripe.PromotionCode | undefined> {
  for await (const candidate of stripe.promotionCodes.list({ customer, active: true, limit: 100, expand: ['data.promotion.coupon'] })) {
    const coupon = candidate.promotion.coupon;
    if (typeof coupon === 'object' && coupon?.valid && coupon.duration === 'forever') return candidate;
  }
  return undefined;
}

/** What a payment added to an account (topups.ts creditOf). */
type Credit = { accountId: string; cents: number; key: string; what: 'card' | 'USDC'; of?: string; markRefunded?: () => Promise<void> };

export function topups(db: D1Database, stripe: Stripe) {
  const ledger = accounts(db);

  /**
   * Take a refunded or disputed payment's credits back, with auto top-up off first: the emptied
   * balance would charge the card again. The balance can go below zero when they were spent.
   */
  async function takeBack(accountId: string, cents: number, ref: string, note: string): Promise<void> {
    await autoTopups(db, stripe).off(accountId);
    await ledger.post(accountId, -cents, 'refund', ref, note);
  }

  /**
   * The credits a payment added and the account they went to, with the key its refund and dispute
   * entries are posted under: a one-time top-up (card, or USDC over x402), an auto top-up, or a
   * monthly reload's invoice, the first one included, which is paid without a Checkout session.
   * Null for a payment that added none.
   */
  async function creditOf(paymentIntentId: string): Promise<Credit | null> {
    const s = (await stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 })).data[0];
    if (s) {
      const topup = await db.prepare(`SELECT * FROM topups WHERE stripe_session_id = ?`).bind(s.id).first<TopupRow>();
      if (!topup?.account_id) return null;
      const markRefunded = async () => void (await db.prepare(`UPDATE topups SET status = 'refunded' WHERE id = ?`).bind(topup.id).run());
      return { accountId: topup.account_id, cents: topup.amount_cents, key: s.id, what: 'card', markRefunded };
    }
    const paid = (await stripe.invoicePayments.list({ payment: { type: 'payment_intent', payment_intent: paymentIntentId }, limit: 1 })).data[0];
    if (paid) {
      // The ledger knows where the invoice's credits went and how many (fulfill and invoicePaid post them under its id).
      const invoiceId = typeof paid.invoice === 'string' ? paid.invoice : paid.invoice.id;
      const credit = await db.prepare(`SELECT account_id, amount_cents FROM ledger WHERE ref = ?`).bind(`invoice:${invoiceId}`).first<{ account_id: string; amount_cents: number }>();
      return credit && { accountId: credit.account_id, cents: credit.amount_cents, key: `invoice:${invoiceId}`, what: 'card', of: 'monthly reload' };
    }
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    const auto = await autoTopups(db, stripe).credited(pi);
    if (auto) return { ...auto, what: 'card', of: 'auto top-up' };
    // x402 purchases have no Checkout session; their PaymentIntent names the account and transaction (services/x402.ts).
    const m = pi.metadata ?? {};
    if (m.app === 'callbay' && m.x402 === '1' && m.account_id && m.transaction) return { accountId: m.account_id, cents: pi.amount, key: `x402:${m.transaction}`, what: 'USDC' };
    return null;
  }

  const noteFor = (c: Credit, event: string) => `${c.what} ${event}${c.of ? `, ${c.of}` : ''}`;

  async function attach(account: Account, customerId: string | null): Promise<void> {
    if (customerId) await db.prepare(`UPDATE accounts SET stripe_customer_id = COALESCE(stripe_customer_id, ?) WHERE id = ?`).bind(customerId, account.id).run();
  }

  /**
   * Cancel the account's live reloads other than `keep`. Replacing a reload (a new monthly
   * purchase) carries on past a failed cancel; the user stopping their reloads sees the failure.
   */
  async function cancelReloads(accountId: string, keep: string | null = null, strict = false): Promise<void> {
    const { results } = await db
      .prepare(`SELECT subscription_id FROM reloads WHERE account_id = ? AND ${LIVE_RELOAD} AND subscription_id IS DISTINCT FROM ?`)
      .bind(accountId, keep)
      .all<{ subscription_id: string }>();
    for (const r of results) {
      const cancel = stripe.subscriptions.cancel(r.subscription_id);
      const sub = strict ? await cancel : await cancel.catch((err) => void console.warn('cancel replaced reload', String(err)));
      if (sub) await syncSubscription(sub);
    }
  }

  /** Make `sub` the account's monthly reload, cancelling any it replaces. */
  async function adoptSubscription(account: Account, sub: Stripe.Subscription, cents: number): Promise<void> {
    await cancelReloads(account.id, sub.id);
    await syncSubscription(sub, account.id, cents);
  }

  async function syncSubscription(sub: Stripe.Subscription, accountId?: string, cents?: number): Promise<void> {
    const renews = sub.items.data[0]?.current_period_end ?? null;
    const amount = cents ?? sub.items.data[0]?.price.unit_amount ?? null;
    const live = sub.status === 'active' || sub.status === 'trialing' || sub.status === 'past_due';
    if (accountId) {
      await db
        .prepare(
          `INSERT INTO reloads (subscription_id, account_id, cents, status, renews_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (subscription_id) DO UPDATE SET account_id = excluded.account_id, cents = excluded.cents, status = excluded.status, renews_at = excluded.renews_at`,
        )
        .bind(sub.id, accountId, amount, sub.status, renews ? renews * 1000 : null)
        .run();
    } else {
      await db
        .prepare(`UPDATE reloads SET status = ?, renews_at = ?, cents = COALESCE(?, cents) WHERE subscription_id = ?`)
        .bind(sub.status, live && renews ? renews * 1000 : null, amount, sub.id)
        .run();
    }
  }

  /** The credits product, carrying the reload descriptor: created in Stripe on first use and cached. */
  async function productId(): Promise<string> {
    const cached = await db.prepare(`SELECT value FROM settings WHERE key = ?`).bind(PRODUCT_KEY).first<{ value: string }>();
    if (cached) return cached.value;
    const product = await stripe.products.create({ ...PRODUCT, statement_descriptor: RELOAD_STATEMENT_DESCRIPTOR, metadata: { app: 'callbay', kind: 'credits' } });
    await db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).bind(PRODUCT_KEY, product.id, now()).run();
    return product.id;
  }

  return {
    /**
     * A Checkout session that adds `amountCents` now and, when `monthly`, again every month
     * (a subscription for that amount). It offers auto top-up, on by default, on Stripe's page
     * (services/auto-topups.ts), so every way to buy credits does. New buyers give an email; existing accounts are passed in.
     * `from` is the browser it started in, so the purchase lands in that visit (lib/ga.ts) and
     * matches its ad click (lib/meta.ts).
     */
    async checkout(opts: { amountCents: number; monthly: boolean; origin: string; email?: string; account?: Account; adjustable?: boolean; promotionCode?: string; from?: Visitor }): Promise<string> {
      const id = newId();
      // X sign-ins may have only a placeholder address; then Checkout asks for one.
      const email = realEmail(opts.account?.email ?? opts.email?.trim().toLowerCase()) ?? undefined;
      const customer = opts.account ? (await db.prepare(`SELECT stripe_customer_id FROM accounts WHERE id = ?`).bind(opts.account.id).first<{ stripe_customer_id: string | null }>())?.stripe_customer_id : null;
      let promotion: Stripe.PromotionCode | undefined;
      const code = opts.promotionCode?.trim();
      if (code) {
        // Resolve emailed codes through Stripe's API and apply the promotion before
        // hosted Checkout opens. Stripe still validates the coupon and its restrictions.
        for await (const candidate of stripe.promotionCodes.list({ code, active: true, limit: 100 })) {
          const restrictedCustomer = typeof candidate.customer === 'string' ? candidate.customer : candidate.customer?.id;
          if ((customer && restrictedCustomer === customer) || (!restrictedCustomer && !candidate.customer_account)) {
            promotion = candidate;
            break;
          }
        }
        if (!promotion) throw new TopupError(PROMOTION_ERROR);
      } else if (customer) {
        promotion = await lifetimePromotion(stripe, customer);
      }
      // Adjustable: $10 units, quantity chosen on Stripe's page (the "add funds" button goes
      // straight there). Otherwise the amount was chosen on our form.
      const price_data = { currency: 'usd', unit_amount: opts.adjustable ? UNIT_CENTS : opts.amountCents, product: await productId() };
      const quantity = opts.adjustable
        ? { quantity: Math.max(1, Math.round(opts.amountCents / UNIT_CENTS)), adjustable_quantity: { enabled: true, minimum: MIN_TOPUP_CENTS / UNIT_CENTS, maximum: MAX_TOPUP_CENTS / UNIT_CENTS } }
        : { quantity: 1 };
      const offer = opts.account?.unmetered ? null : checkoutOffer(opts.account ? await autoTopupOf(db, opts.account.id) : null);
      const session = await stripe.checkout.sessions.create({
        ...(offer ? checkoutParams(offer, opts.monthly ? 'subscription' : 'payment') : {}),
        ...(customer ? { customer } : { customer_email: email }),
        // No client_reference_id: other apps on this Stripe account (skillbay) treat any session
        // carrying one as theirs. Ours are found by session id and tagged app=callbay.
        success_url: `${opts.origin}/welcome?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${opts.origin}/`,
        ...(promotion ? { discounts: [{ promotion_code: promotion.id }] } : { allow_promotion_codes: true }),
        metadata: { app: 'callbay', topup_id: id },
        ...(opts.monthly
          ? {
              mode: 'subscription' as const,
              line_items: [{ ...quantity, price_data: { ...price_data, recurring: { interval: 'month' as const } } }],
              subscription_data: { metadata: { app: 'callbay', topup_id: id } },
            }
          : {
              mode: 'payment' as const,
              line_items: [{ ...quantity, price_data }],
              payment_intent_data: { statement_descriptor_suffix: STATEMENT_SUFFIX },
              ...(customer ? {} : { customer_creation: 'always' as const }),
            }),
      }).catch((err: unknown) => {
        if (promotion && err instanceof Stripe.errors.StripeInvalidRequestError && /^(discounts|promotion_code|coupon)(\[|$)/.test(err.param ?? '')) throw new TopupError(PROMOTION_ERROR);
        throw err;
      });
      const { ga, meta, touch } = opts.from ?? { ga: null, meta: null, touch: null };
      await db
        .prepare(
          `INSERT INTO topups (id, account_id, email, amount_cents, monthly, stripe_session_id, ga_client_id, ga_session_id, meta_fbp, meta_fbc, meta_ip, meta_user_agent, first_touch, reddit_visit_id, auto_topup_cents, auto_topup_below_cents, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, opts.account?.id ?? null, email ?? null, opts.amountCents, opts.monthly ? 1 : 0, session.id, ga?.clientId ?? null, ga?.sessionId ?? null, meta?.fbp ?? null, meta?.fbc ?? null, meta?.ip ?? null, meta?.userAgent ?? null, touch ? JSON.stringify(touch) : null, opts.from?.redditVisitId ?? null, offer?.cents ?? null, offer?.belowCents ?? null, now())
        .run();
      await recordEvent({ DB: db }, {
        accountId: opts.account?.id ?? null,
        name: 'checkout_started',
        surface: 'web',
        props: {
          topup_id: id,
          transaction_id: session.id,
          amount_cents: opts.amountCents,
          monthly: opts.monthly,
          adjustable: Boolean(opts.adjustable),
          promotion: promotion?.code ?? null,
          auto_topup_offer: Boolean(offer),
          source: touch?.source ?? null,
          medium: touch?.medium ?? null,
        },
      });
      return session.url!;
    },

    /**
     * Credit a completed Checkout session. Called by both the webhook and the success page:
     * ledger refs (the session, or the first invoice) make the money land exactly once.
     */
    async fulfill(sessionId: string): Promise<{ account: Account; topup: TopupRow; paidCents: number; firstPayment: boolean } | null> {
      const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['subscription.default_payment_method', 'invoice', 'payment_intent.payment_method'] });
      if (session.status !== 'complete' || session.payment_status === 'unpaid') return null;
      const topup = await db.prepare(`SELECT * FROM topups WHERE stripe_session_id = ?`).bind(sessionId).first<TopupRow>();
      if (!topup) return null;
      const email = topup.email ?? session.customer_details?.email;
      const account = topup.account_id ? await ledger.byId(topup.account_id) : email ? await ledger.ensure(email) : null;
      if (!account) return null;
      await attach(account, typeof session.customer === 'string' ? session.customer : (session.customer?.id ?? null));
      // An account known only by an X placeholder learns its real email from Checkout.
      const paidEmail = session.customer_details?.email?.toLowerCase();
      if (paidEmail && !realEmail(account.email))
        await db
          .prepare(`UPDATE accounts SET email = ?1 WHERE id = ?2 AND NOT EXISTS (SELECT 1 FROM accounts other WHERE other.email = ?1 AND other.id <> ?2)`)
          .bind(paidEmail, account.id)
          .run();
      // What was actually bought: with an adjustable quantity the buyer may have changed it.
      const creditCents = session.amount_subtotal ?? topup.amount_cents;
      await db
        .prepare(`UPDATE topups SET account_id = ?, amount_cents = ?, status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE id = ?`)
        .bind(account.id, creditCents, now(), topup.id)
        .run();
      if (topup.reddit_visit_id) {
        await attachRedditVisit(db, account.id, topup.reddit_visit_id);
        account.reddit_first_visit_id ??= topup.reddit_visit_id;
        account.reddit_last_visit_id = topup.reddit_visit_id;
      }

      if (session.mode === 'subscription') {
        const sub = session.subscription as Stripe.Subscription;
        const invoice = session.invoice as Stripe.Invoice | null;
        await adoptSubscription(account, sub, creditCents);
        // Credits are the face value purchased, before the Checkout coupon. Use the same
        // invoice subtotal as invoicePaid so either webhook order credits it exactly once.
        if (invoice?.status === 'paid') await ledger.post(account.id, invoice.subtotal, 'topup', `invoice:${invoice.id}`, 'card, reloads monthly');
      } else {
        await ledger.post(account.id, creditCents, 'topup', `stripe:${sessionId}`, 'card');
      }
      await autoTopups(db, stripe).checkoutDone(session, topup.id, account.id);
      const first = await db.prepare(`SELECT id FROM topups WHERE account_id = ? AND status = 'paid' ORDER BY paid_at, created_at, id LIMIT 1`).bind(account.id).first<{ id: string }>();
      return { account, topup: { ...topup, account_id: account.id, amount_cents: creditCents, status: 'paid' }, paidCents: session.amount_total ?? creditCents, firstPayment: first?.id === topup.id };
    },

    /**
     * A paid subscription invoice: the monthly reload (the first one is also credited by fulfill; same ref).
     * Returns the account a monthly reload landed on, or null for anything else.
     */
    async invoicePaid(invoice: Stripe.Invoice): Promise<{ accountId: string; cents: number } | null> {
      const subId = subscriptionOf(invoice);
      if (!subId || invoice.status !== 'paid' || invoice.subtotal <= 0) return null;
      const row = await db.prepare(`SELECT account_id AS id FROM reloads WHERE subscription_id = ?`).bind(subId).first<{ id: string }>();
      if (!row) return null; // the first invoice can beat checkout.session.completed; fulfill credits it
      const kind = invoice.billing_reason === 'subscription_cycle' ? 'reload' : 'topup';
      await ledger.post(row.id, invoice.subtotal, kind, `invoice:${invoice.id}`, kind === 'reload' ? 'monthly reload' : 'card, reloads monthly');
      return kind === 'reload' ? { accountId: row.id, cents: invoice.amount_paid } : null;
    },

    syncSubscription: (sub: Stripe.Subscription) => syncSubscription(sub),

    /**
     * Someone paid signed out and then signed in as a different identity (another email, or
     * X): move the account that checkout created into theirs. Only an account nobody owns yet,
     * with no key and none of CLAIM_TABLES.refuse, can be claimed, and only by someone holding
     * its checkout id. Returns false when there is nothing that may be moved.
     */
    async claim(fromId: string, to: Account): Promise<boolean> {
      const unused = CLAIM_TABLES.refuse.map((t) => `NOT EXISTS (SELECT 1 FROM ${t} WHERE account_id = accounts.id)`).join(' AND ');
      const from = await db
        .prepare(`SELECT stripe_customer_id FROM accounts WHERE id = ? AND user_id IS NULL AND key_hash IS NULL AND ${unused}`)
        .bind(fromId)
        .first<{ stripe_customer_id: string | null }>();
      if (!from || fromId === to.id) return false;
      // The claimed purchase is the newest, so its monthly reload replaces any the account had.
      const claimed = await db.prepare(`SELECT 1 FROM reloads WHERE account_id = ? AND ${LIVE_RELOAD}`).bind(fromId).first();
      if (claimed) await cancelReloads(to.id);
      await db.batch([
        ...CLAIM_TABLES.move.map((t) => db.prepare(`UPDATE ${t} SET account_id = ?1 WHERE account_id = ?2`).bind(to.id, fromId)),
        db.prepare(`UPDATE drip_sends SET account_id = ?1 WHERE account_id = ?2 AND NOT EXISTS (SELECT 1 FROM drip_sends x WHERE x.account_id = ?1 AND x.step = drip_sends.step)`).bind(to.id, fromId),
        db.prepare(`UPDATE topup_bonuses SET account_id = ?1 WHERE account_id = ?2 AND NOT EXISTS (SELECT 1 FROM topup_bonuses x WHERE x.account_id = ?1)`).bind(to.id, fromId),
        ...[...CLAIM_TABLES.merge, ...CLAIM_TABLES.drop].map((t) => db.prepare(`DELETE FROM ${t} WHERE account_id = ?`).bind(fromId)),
        db.prepare(`UPDATE accounts SET stripe_customer_id = COALESCE(stripe_customer_id, ?), reddit_first_visit_id = COALESCE(reddit_first_visit_id, (SELECT reddit_first_visit_id FROM accounts WHERE id = ?)), reddit_last_visit_id = COALESCE((SELECT reddit_last_visit_id FROM accounts WHERE id = ?), reddit_last_visit_id) WHERE id = ?`).bind(from.stripe_customer_id, fromId, fromId, to.id),
        autoTopups(db, stripe).moveStatement(fromId, to.id),
        db.prepare(`DELETE FROM accounts WHERE id = ?`).bind(fromId),
      ]);
      return true;
    },

    /** Stop every monthly reload now. Credits already loaded stay. */
    stopReload: (accountId: string) => cancelReloads(accountId, null, true),

    /** A refunded payment takes its credits back out. Stripe refuses refunds while a dispute is open. */
    async refunded(paymentIntentId: string): Promise<void> {
      const c = await creditOf(paymentIntentId);
      if (!c) return;
      await c.markRefunded?.();
      if (c.cents) await takeBack(c.accountId, c.cents, `refund:${c.key}`, noteFor(c, 'refund'));
      await recordEvent({ DB: db }, { accountId: c.accountId, name: 'payment_refunded', surface: 'stripe', props: { cents: c.cents, what: c.what, of: c.of ?? 'topup' } });
    },

    /**
     * When a dispute withdraws a payment's money, its credits come out too, so they can't be spent
     * while the bank holds it: a customer who disputed a $30 monthly reload as fraud still had the
     * $30 it added. Inquiries withdraw nothing, and credits a refund already took stay out once.
     */
    async disputeWithdrew(dispute: Stripe.Dispute): Promise<void> {
      const pi = typeof dispute.payment_intent === 'string' ? dispute.payment_intent : dispute.payment_intent?.id;
      const c = pi ? await creditOf(pi) : null;
      if (!c?.cents || (await db.prepare(`SELECT 1 FROM ledger WHERE ref = ?`).bind(`refund:${c.key}`).first())) return;
      await takeBack(c.accountId, c.cents, `dispute:${dispute.id}`, noteFor(c, 'dispute'));
      await recordEvent({ DB: db }, { accountId: c.accountId, name: 'payment_disputed', surface: 'stripe', props: { cents: c.cents, what: c.what, of: c.of ?? 'topup' } });
    },

    /** A dispute we won gives back what its withdrawal took. */
    async disputeReinstated(disputeId: string): Promise<void> {
      const taken = await db.prepare(`SELECT account_id, amount_cents FROM ledger WHERE ref = ?`).bind(`dispute:${disputeId}`).first<{ account_id: string; amount_cents: number }>();
      if (taken) {
        await ledger.post(taken.account_id, -taken.amount_cents, 'adjustment', `dispute:${disputeId}:won`, 'dispute won, credits back');
        await recordEvent({ DB: db }, { accountId: taken.account_id, name: 'payment_dispute_won', surface: 'stripe', props: { cents: taken.amount_cents } });
      }
    },
  };
}

export async function verifyWebhook(stripe: Stripe, body: string, signature: string, secret: string): Promise<Stripe.Event> {
  return stripe.webhooks.constructEventAsync(body, signature, secret, undefined, Stripe.createSubtleCryptoProvider());
}
