/**
 * What GA (lib/ga.ts) and Meta (lib/meta.ts) hear about an account: its sign_up, purchases and
 * reloads, and the calls its agent places. Events go out under the account's id (GA's user_id,
 * Meta's hashed external_id) and its browser's ids, so activity that happens with no browser
 * (webhooks, agents) still joins the visits and ad clicks that led to it.
 *
 * Every event also lands in the first-party analytics_events table (services/events.ts), even
 * when GA/Meta/Reddit are unset or the browser blocks them.
 */
import { decodeFirstTouch, firstTouchUserProperties, type FirstTouch } from '../lib/first-touch';
import { gaEmailHash, sendGa, type GaClient, type GaEvent } from '../lib/ga';
import { realEmail } from '../lib/auth-options';
import { newId, now } from '../lib/ids';
import { metaConversions, type MetaBrowser, type MetaEvent } from '../lib/meta';
import type { Account } from './accounts';
import { attachRedditVisit, redditConversions } from '../lib/reddit';
import { recordEvent } from './events';

/**
 * A stable stand-in client id for an account GA has never seen in a browser, shaped like gtag's
 * ("<random>.<first seen>") so GA counts it as one client.
 */
function serverClient(account: Account): GaClient {
  let h = 2166136261;
  for (const ch of account.id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return { clientId: `${h}.${Math.floor(account.created_at / 1000)}`, sessionId: null };
}

/**
 * The Meta side of an event. Calls carry nothing about who was called or why: the category
 * alone can be health information, which Meta must not get.
 */
function metaEvent(account: Account, e: GaEvent): MetaEvent | null {
  switch (e.name) {
    case 'sign_up':
      return { name: 'CompleteRegistration', id: `signup:${account.id}` };
    case 'purchase':
      return {
        name: 'Purchase',
        id: String(e.params?.transaction_id),
        ...(e.params?.reload ? { actionSource: 'system_generated' as const } : {}),
        customData: { currency: 'USD', value: Number(e.params?.value) },
      };
    case 'call_placed':
      return { name: 'CallPlaced', id: String(e.params?.call_id ?? newId()) };
    default:
      return null;
  }
}

/** The browser an event came from, as each of GA and Meta knows it, and where it first came from. */
export interface Visitor {
  ga: GaClient | null;
  meta: MetaBrowser | null;
  touch?: FirstTouch | null;
  /** Latest paid Reddit landing recorded by call4me, not Reddit's attributed click/view. */
  redditVisitId?: string | null;
}

/** GA's hashed email for an account; none for X sign-ins known only by a placeholder address. */
export const emailHashOf = async (account: Pick<Account, 'email'>): Promise<string | null> => {
  const email = realEmail(account.email);
  return email ? gaEmailHash(email) : null;
};

/** The surface an account signed up from: its first landing tells checkout and MCP installs apart. */
function signupSurface(touch: FirstTouch | null): string {
  const landing = touch?.landing ?? '';
  if (landing.startsWith('/mcp')) return 'mcp';
  if (landing.startsWith('/welcome') || landing.startsWith('/add/')) return 'checkout';
  if (landing.startsWith('/instinct')) return 'instinct';
  if (landing.startsWith('/account/call-link') || landing.startsWith('/i/')) return 'call_link';
  return 'web';
}

export function analytics(env: Pick<Env, 'DB' | 'GA_API_SECRET' | 'META_PIXEL_ID' | 'META_CAPI_TOKEN' | 'REDDIT_PIXEL_ID' | 'REDDIT_CAPI_TOKEN' | 'REDDIT_TEST_ID'>) {
  const db = env.DB;
  const metaOn = Boolean(env.META_PIXEL_ID && env.META_CAPI_TOKEN);

  /** sign_up goes out once per account, ahead of its first tracked activity, to GA and Meta alike. */
  async function claimSignup(account: Account, touch: FirstTouch | null): Promise<{ events: GaEvent[]; claimed: boolean }> {
    if (account.ga_signup_at !== null) return { events: [], claimed: false };
    const claimed = await db.prepare(`UPDATE accounts SET ga_signup_at = ? WHERE id = ? AND ga_signup_at IS NULL`).bind(now(), account.id).run();
    if (!claimed.meta.changes) return { events: [], claimed: false };
    // An account opened by a checkout has no sign-in yet.
    const provider = await db
      .prepare(`SELECT p."providerId" AS provider FROM accounts a JOIN "account" p ON p."userId" = a.user_id WHERE a.id = ? LIMIT 1`)
      .bind(account.id)
      .first<{ provider: string }>();
    return {
      events: [{
        name: 'sign_up',
        params: {
          method: provider?.provider ?? 'checkout',
          surface: signupSurface(touch),
          ...(touch?.source ? { source: touch.source } : {}),
          ...(touch?.medium ? { medium: touch.medium } : {}),
        },
      }],
      claimed: true,
    };
  }

  /**
   * The account's first touch: the one it already has, else this browser's, kept from now on.
   * Every GA event then carries it as user properties, which GA has even for buyers who block
   * gtag and for calls an agent places, so revenue and calls report by where the account came from.
   */
  async function firstTouch(account: Account, from: Visitor): Promise<FirstTouch | null> {
    const kept = decodeFirstTouch(account.first_touch);
    if (kept || !from.touch) return kept;
    await db.prepare(`UPDATE accounts SET first_touch = ? WHERE id = ? AND first_touch IS NULL`).bind(JSON.stringify(from.touch), account.id).run();
    account.first_touch = JSON.stringify(from.touch);
    return from.touch;
  }

  async function track(account: Account, events: GaEvent[], from: Visitor = { ga: null, meta: null }): Promise<void> {
    if (from.redditVisitId) {
      await attachRedditVisit(db, account.id, from.redditVisitId);
      account.reddit_first_visit_id ??= from.redditVisitId;
      account.reddit_last_visit_id = from.redditVisitId;
    }
    const touch = await firstTouch(account, from);
    const signup = await claimSignup(account, touch);
    const all = [...signup.events, ...events];
    // The first-party record always lands, even with GA/Meta/Reddit unset or blocked.
    await Promise.all(all.map((event) => recordEvent(env, { accountId: account.id, name: event.name, surface: typeof event.params?.surface === 'string' ? event.params.surface : typeof event.params?.channel === 'string' ? event.params.channel : null, props: event.params ?? {} })));
    if (!env.GA_API_SECRET && !metaOn && !env.REDDIT_PIXEL_ID && !env.REDDIT_CAPI_TOKEN) return;
    const client = from.ga ?? (account.ga_client_id ? { clientId: account.ga_client_id, sessionId: null } : serverClient(account));
    // The account's last known Meta ids stand in for any the event's own browser lacks.
    const browser: MetaBrowser = {
      fbp: from.meta?.fbp ?? account.meta_fbp,
      fbc: from.meta?.fbc ?? account.meta_fbc,
      ip: from.meta?.ip ?? null,
      userAgent: from.meta?.userAgent ?? null,
      url: from.meta?.url ?? null,
    };
    const metaEvents = all.map((event) => metaEvent(account, event)).filter((e): e is MetaEvent => e !== null);
    const meta = metaConversions(env);
    const eventAt = now();
    await Promise.all([
      sendGa(env, { client, userId: account.id, emailHash: await emailHashOf(account), userProperties: touch ? firstTouchUserProperties(touch) : undefined, events: all }),
      ...metaEvents.map((event) => meta.queue(account, browser, event, eventAt)),
      signup.claimed
        ? redditConversions(env).queue(account, { trackingType: 'SIGN_UP', conversionId: `signup:${account.id}`, sourceRef: account.id, at: now(), website: true }, from.redditVisitId)
        : Promise.resolve(),
    ]);
  }

  return {
    track,

    /** Record a first-party product event for an account without sending it to ad platforms. */
    async event(account: Pick<Account, 'id'>, name: string, props: Record<string, string | number | boolean | null | undefined> = {}, surface?: string | null): Promise<void> {
      await recordEvent(env, { accountId: account.id, name, props, surface });
    },

    /** A signed-in page view: remember the browser for later server-side events, and report a new sign-up from it. */
    async seen(account: Account, from: Visitor): Promise<void> {
      if (from.redditVisitId) {
        await attachRedditVisit(db, account.id, from.redditVisitId);
        account.reddit_first_visit_id ??= from.redditVisitId;
        account.reddit_last_visit_id = from.redditVisitId;
      }
      const fbp = from.meta?.fbp ?? null;
      const fbc = from.meta?.fbc ?? null;
      if ((fbp && fbp !== account.meta_fbp) || (fbc && fbc !== account.meta_fbc)) {
        await db.prepare(`UPDATE accounts SET meta_fbp = COALESCE(?, meta_fbp), meta_fbc = COALESCE(?, meta_fbc) WHERE id = ?`).bind(fbp, fbc, account.id).run();
      }
      await firstTouch(account, from);
      if (from.ga && from.ga.clientId !== account.ga_client_id) await db.prepare(`UPDATE accounts SET ga_client_id = ? WHERE id = ?`).bind(from.ga.clientId, account.id).run();
      if (account.ga_signup_at === null) await track(account, [], from);
      // A new GA session after signup is a returning visit: report it once per session.
      const sessionId = from.ga?.sessionId ?? null;
      if (sessionId && sessionId !== account.ga_last_session_id) {
        await db.prepare(`UPDATE accounts SET ga_last_session_id = ? WHERE id = ?`).bind(sessionId, account.id).run();
        account.ga_last_session_id = sessionId;
        if (account.ga_signup_at !== null) await track(account, [{ name: 'login', params: { method: 'session' } }], from);
      }
    },

    /** Credits bought: a checkout (`transactionId` is its Stripe session) or a monthly reload (its invoice). */
    async purchase(account: Account, opts: { transactionId: string; cents: number; reload: boolean; firstPayment?: boolean; from?: Visitor }): Promise<void> {
      const params = { transaction_id: opts.transactionId, currency: 'USD', value: opts.cents / 100, reload: opts.reload };
      await track(account, [{ name: 'purchase', params }], opts.from);
      const visitId = opts.from?.redditVisitId ?? account.reddit_last_visit_id ?? account.reddit_first_visit_id;
      const reddit = redditConversions(env);
      await reddit.queue(account, { trackingType: 'PURCHASE', conversionId: `purchase:${opts.transactionId}`, sourceRef: opts.transactionId, at: now(), value: opts.cents / 100, website: !opts.reload }, visitId);
      if (opts.firstPayment) {
        await reddit.queue(account, { trackingType: 'CUSTOM', customEventName: 'First payment', conversionId: `first_payment:${account.id}`, sourceRef: account.id, at: now(), website: true }, visitId);
      }
    },

    /** A checkout session was created, signed in or not: the step before purchase that was invisible. */
    async checkoutStarted(opts: { account?: Account | null; transactionId: string; cents: number; monthly: boolean; promotion?: string | null; from?: Visitor }): Promise<void> {
      const touch = opts.from?.touch ?? decodeFirstTouch(opts.account?.first_touch);
      await recordEvent(env, {
        accountId: opts.account?.id ?? null,
        name: 'checkout_started',
        surface: 'web',
        props: { transaction_id: opts.transactionId, amount_cents: opts.cents, monthly: opts.monthly, promotion: opts.promotion ?? null, source: touch?.source ?? null, medium: touch?.medium ?? null },
      });
      if (!env.GA_API_SECRET) return;
      const client = opts.from?.ga ?? (opts.account?.ga_client_id ? { clientId: opts.account.ga_client_id, sessionId: null } : null);
      if (!client) return;
      await sendGa(env, {
        client,
        userId: opts.account?.id,
        emailHash: opts.account ? await emailHashOf(opts.account) : null,
        userProperties: touch ? firstTouchUserProperties(touch) : undefined,
        events: [{ name: 'begin_checkout', params: { transaction_id: opts.transactionId, currency: 'USD', value: opts.cents / 100, monthly: opts.monthly } }],
      });
    },
  };
}
