import { Hono } from 'hono';
import { z } from 'zod';
import { createAuth } from '../lib/auth';
import { callFormDraft, callInputFromDraft, signCallLink, verifyCallLink, type CallFormDraft } from '../lib/call-form';
import { fingerprintOf, IdempotentReplay } from '../lib/idempotency';
import { placeCallInput } from '../lib/call-schema';
import { field, origin, ownerKey, sameOrigin, stripeFor, viewerKey, visitor, type AppContext, type AppEnv } from '../lib/context';
import { accountPrompt, aiCallAssistantPrompt, callPrompt, companiesPrompt, studentsPrompt, examplesPrompt, voicesPrompt, installPrompt, privacyPrompt, rulesPrompt, supportPrompt, taskPrompt, termsPrompt } from '../lib/prompts';
import { verifyEmailToken } from '../lib/email-tracking';
import { firstTouchCookie, firstTouchOf } from '../lib/first-touch';
import { recordEvent } from '../services/events';
import { PAGES } from '../lib/pages';
import { confirmVerificationInput } from '../lib/number-schema';
import { callView, hangUp, usageView } from '../services/call-ops';
import { accounts, type Account } from '../services/accounts';
import { ACTIVE, calls, CallError } from '../services/calls';
import { placeCall, pricePerMinute } from '../services/dialer';
import { zdrPrice } from '../lib/rates';
import { catalog, PROFILE_FIELDS, type Profile, type ProfileKey } from '../services/intake';
import { NumberError, numbers } from '../services/numbers';
import { textInboxes } from '../services/texts';
import { outlive } from '../lib/outlive';
import { ProfileError, profiles } from '../services/profiles';
import { MIN_TOPUP_CENTS, parseAmountCents, reloadOf, topups, TopupError } from '../services/topups';
import { autoTopupOf, autoTopupOfAccount, autoTopupOn, autoTopups, parseBelowCents } from '../services/auto-topups';
import { addCreditsAccount, addCreditsPath, validUnsubscribe } from '../services/drip';
import { safeEqual } from '../lib/keys';
import { validCampaignUnsubscribe } from '../services/campaign-unsubscribe';
import { getCallRecordings, linkedAudio, recordingUrl } from '../services/recordings';
import { AccountPage, CallPage, NewKeyPage, type CallRecordings } from '../views/account';
import { InstinctCallLinkPage } from '../views/instinct';
import { AboutPage, AddCreditsPage, HomePage, MessagePage, PricingPage, PrivacyPage, RulesPage, SupportPage, TermsPage, UnsubscribePage, WelcomePage } from '../views/public';
import { ExamplesPage } from '../views/examples';
import { VoicesPage } from '../views/voices';
import { AngryFunnyPage, type AngrySection } from '../views/angry-funny';
import { exampleAudio } from '../lib/example-audio';
import { CompaniesPage } from '../views/companies';
import { SuperintelligenceCallingPage } from '../views/superintelligence-calling';
import { HoldTimesPage } from '../views/hold-times';
import { StudentsPage } from '../views/students';
import { AiCallAssistantPage } from '../views/ai-call-assistant';
import { TaskPage } from '../views/tasks';
import { TASKS } from '../../content/tasks';
import { PrototypePage, PROTOTYPE_STYLES, type PrototypeStyle } from '../views/prototypes';

export const pub = new Hono<AppEnv>();

const signedIn = (c: AppContext) => Boolean(c.get('account'));

const EMAIL_PIXEL = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), (ch) => ch.charCodeAt(0));

/** Open pixel for tracked lifecycle emails. Always answers the image; bad tokens record nothing. */
pub.get('/e/o/:token', async (c) => {
  const token = c.req.param('token').replace(/\.gif$/, '');
  const payload = await verifyEmailToken(c.env.BETTER_AUTH_SECRET, token);
  if (payload) c.executionCtx.waitUntil(recordEvent(c.env, { accountId: payload.a, name: 'email_opened', props: { campaign: payload.c } }));
  return new Response(EMAIL_PIXEL, { headers: { 'content-type': 'image/gif', 'cache-control': 'no-store', 'content-length': String(EMAIL_PIXEL.length) } });
});

/** Click redirect for tracked lifecycle emails. The signed token carries the target URL. */
pub.get('/e/c/:token', async (c) => {
  const payload = await verifyEmailToken(c.env.BETTER_AUTH_SECRET, c.req.param('token'));
  if (!payload?.u || !/^https?:\/\//i.test(payload.u)) return c.redirect('/', 302);
  c.executionCtx.waitUntil(recordEvent(c.env, { accountId: payload.a, name: 'email_clicked', props: { campaign: payload.c, host: (() => { try { return new URL(payload.u!).hostname; } catch { return 'unknown'; } })() } }));
  return c.redirect(payload.u, 302);
});

/** First-party mirror of whitelisted browser events (layout.tsx), so ad blockers don't hide them. */
const CLIENT_EVENTS = new Set(['page_view', 'link_click', 'form_submit', 'prompt_copied', 'audio_play', 'blog_scroll']);
pub.post('/track', async (c) => {
  if (!sameOrigin(c)) return c.body(null, 403);
  const body = (await c.req.json().catch(() => null)) as { name?: unknown; props?: unknown } | null;
  if (!body || typeof body.name !== 'string' || !CLIENT_EVENTS.has(body.name)) return c.body(null, 204);
  const props = body.props && typeof body.props === 'object' && !Array.isArray(body.props) ? { ...(body.props as Record<string, string | number | boolean | null>) } : {};
  let name = `client_${body.name}`;
  if (body.name === 'page_view') {
    name = 'page_view';
    const path = typeof props.path === 'string' && props.path.startsWith('/') ? props.path.slice(0, 200) : '/';
    const referrer = typeof props.referrer === 'string' ? props.referrer : '';
    const host = new URL(c.req.url).hostname;
    const touch = firstTouchCookie(c.req.header('cookie')) ?? firstTouchOf(new URL(`https://${host}${path}`), referrer || null);
    delete props.path;
    delete props.referrer;
    Object.assign(props, { path, source: touch?.source ?? null, medium: touch?.medium ?? null, campaign: touch?.campaign ?? null, reddit: Boolean(c.get('redditVisitId')) });
  }
  c.executionCtx.waitUntil(recordEvent(c.env, { accountId: c.get('account')?.id ?? null, name, surface: 'web', props }));
  return c.body(null, 204);
});
const home = async (c: AppContext, extra: { error?: string; amount?: string } = {}, status: 200 | 400 = 200) =>
  c.html(
    <HomePage origin={origin(c)} pricePerMinuteCents={pricePerMinute(c.env)} signedIn={signedIn(c)} installPrompt={installPrompt(origin(c), await viewerKey(c))} countries={await numbers(c.env).offers()} {...extra} />,
    status,
  );

pub.get('/', (c) => home(c));
// Design comparisons reuse the homepage content and account-aware setup prompt.
// They stay out of search results and never replace the live homepage.
pub.get('/prototypes', (c) => c.redirect('/prototypes/userjot', 302));
pub.get('/prototypes/:style', async (c) => {
  const style = c.req.param('style');
  if (!PROTOTYPE_STYLES.includes(style as PrototypeStyle)) return c.notFound();
  c.header('cache-control', 'private, no-store');
  return c.html(<PrototypePage style={style as PrototypeStyle} origin={origin(c)} pricePerMinuteCents={pricePerMinute(c.env)} signedIn={signedIn(c)} installPrompt={installPrompt(origin(c), await viewerKey(c))} countries={await numbers(c.env).offers()} />);
});
// `/home` was an early public URL and is still in Google's crawl history. Keep it as a
// permanent alias so old links resolve to the canonical root instead of ending at a 404.
pub.get('/home', (c) => c.redirect('/', 301));
pub.get('/examples', async (c) => c.html(<ExamplesPage signedIn={signedIn(c)} agentPrompt={examplesPrompt(origin(c), await viewerKey(c))} />));
pub.get('/ai-call-assistant', async (c) => c.html(<AiCallAssistantPage signedIn={signedIn(c)} pricePerMinuteCents={pricePerMinute(c.env)} agentPrompt={aiCallAssistantPrompt(origin(c), await viewerKey(c))} />));
for (const task of TASKS) {
  const path = PAGES[task.key].path;
  pub.get(path, async (c) => c.html(<TaskPage task={task} signedIn={signedIn(c)} pricePerMinuteCents={pricePerMinute(c.env)} agentPrompt={taskPrompt(origin(c), await viewerKey(c), path, task.ask)} />));
}
pub.get('/students', async (c) => c.html(<StudentsPage signedIn={signedIn(c)} agentPrompt={studentsPrompt(origin(c), await viewerKey(c))} />));
// Where the GitHub Student Developer Pack and accessibility outreach point.
pub.get('/github-students', (c) => c.redirect('/students', 301));
pub.get('/accessibility', (c) => c.redirect('/students', 301));
pub.get('/companies', async (c) => c.html(<CompaniesPage signedIn={signedIn(c)} agentPrompt={companiesPrompt(origin(c), await viewerKey(c))} />));
pub.get('/hold-times', (c) => c.html(<HoldTimesPage signedIn={signedIn(c)} />));
pub.get('/superintelligence-calling-index', (c) => c.html(<SuperintelligenceCallingPage signedIn={signedIn(c)} />));
pub.get('/voices', async (c) => c.html(<VoicesPage signedIn={signedIn(c)} agentPrompt={voicesPrompt(origin(c), await viewerKey(c))} />));
// Unlisted, and its content stays out of the repository: rendered from the private R2 bucket
// (views/angry-funny.tsx). Missing content or a missing binding is simply not found.
const UNLISTED = { 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'private, no-store' };
pub.get('/angry-funny', async (c) => {
  const content = await c.env.PRIVATE_PAGES?.get('angry-funny/content.json');
  if (!content) return c.notFound();
  const sections = await content.json<AngrySection[]>();
  return c.html(<AngryFunnyPage signedIn={signedIn(c)} sections={sections} />, 200, UNLISTED);
});
pub.on(['GET', 'HEAD'], '/angry-funny/clips/:file{angry-[a-z0-9-]+\\.mp3}', async (c) => {
  const clip = await c.env.PRIVATE_PAGES?.get(`angry-funny/clips/${c.req.param('file')}`);
  if (!clip) return c.notFound();
  return exampleAudio(c.req.raw, new Response(clip.body, { headers: { 'content-type': 'audio/mpeg', etag: clip.httpEtag, ...UNLISTED } }));
});

/**
 * "add funds": straight to Stripe, signed in or not. Credits come in $10 units (the buyer
 * picks how many there) and reload monthly by default, like the form. Signed out, Stripe
 * collects the email; the credits land on the account for that email, which the buyer gets
 * by signing in with it (or claims from the welcome page under another sign-in).
 */
pub.post('/add-funds', async (c) => {
  const url = await topups(c.env.DB, stripeFor(c)).checkout({ amountCents: MIN_TOPUP_CENTS, monthly: true, adjustable: true, origin: origin(c), account: c.get('account') ?? undefined, from: visitor(c) });
  return c.redirect(url, 303);
});

/** The amount form on the home page; works signed out too (see /add-funds). */
pub.post('/buy', async (c) => {
  const form = await c.req.formData();
  const amount = field(form, 'amount', 20);
  try {
    const url = await topups(c.env.DB, stripeFor(c)).checkout({ amountCents: parseAmountCents(amount), monthly: form.get('monthly') === 'on', origin: origin(c), account: c.get('account') ?? undefined, from: visitor(c) });
    return c.redirect(url, 303);
  } catch (err) {
    if (err instanceof TopupError) return home(c, { error: err.message, amount }, 400);
    throw err;
  }
});

pub.get('/welcome', async (c) => {
  const sessionId = c.req.query('session_id');
  if (!sessionId) return c.redirect('/', 302);
  const t = topups(c.env.DB, stripeFor(c));
  const done = await t.fulfill(sessionId);
  if (!done) return c.html(<WelcomePage pending apiKey={null} installPrompt="" balanceCents={0} email="" />);
  const redditEvents = [
    { name: 'Purchase' as const, conversionId: `purchase:${sessionId}`, currency: 'USD' as const, value: done.paidCents / 100, itemCount: 1 },
    ...(done.firstPayment ? [{ name: 'Custom' as const, customEventName: 'First payment', conversionId: `first_payment:${done.account.id}` }] : []),
  ];
  const viewer = c.get('account');
  const autoTopupTerms = async (accountId: string) => {
    const auto = await autoTopupOf(c.env.DB, accountId);
    return autoTopupOn(auto) ? auto : null;
  };
  // Paid signed out: the credits wait on the account for the checkout email. Signing in with
  // that email opens it; signing in any other way brings the buyer back here to claim it.
  if (!viewer) {
    const balance = await accounts(c.env.DB).balanceCents(done.account.id);
    return c.html(<WelcomePage signedOut apiKey={null} installPrompt="" balanceCents={balance} email={done.account.email} next={`/welcome?session_id=${encodeURIComponent(sessionId)}`} redditEvents={redditEvents} autoTopup={await autoTopupTerms(done.account.id)} />);
  }
  const owner = viewer.id === done.account.id || (await t.claim(done.account.id, viewer)) ? viewer : null;
  if (!owner) return c.html(<MessagePage title="already claimed" message={`these credits belong to the account for ${done.account.email}. sign in with that email to use them.`} signedIn />, 409);
  const key = await ownerKey(c, owner);
  const [balance, owned] = await Promise.all([accounts(c.env.DB).balanceCents(owner.id), numbers(c.env).views(owner.id)]);
  return c.html(<WelcomePage apiKey={key} installPrompt={installPrompt(origin(c), key)} balanceCents={balance} email={owner.email} numbers={owned} redditEvents={redditEvents} askFoundVia={!owner.found_via} autoTopup={await autoTopupTerms(owner.id)} />);
});

// ---- account

async function accountPage(
  c: AppContext,
  account: Account,
  errors: {
    error?: string;
    autoTopupError?: string;
    numberError?: string;
    ownNumberError?: string;
    profileProblems?: ProfileError['problems'];
    profileDraft?: Profile;
    callForm?: { error?: string; draft?: CallFormDraft };
    password?: { error?: string; notice?: string };
  } = {},
) {
  const n = numbers(c.env);
  const [summary, rows, owned, pending, own, offers, reload, key, profile, usage, inboxes] = await Promise.all([
    // Balance and credits held for live calls in one round trip.
    c.env.DB
      .prepare(
        `SELECT (SELECT CAST(COALESCE(SUM(amount_cents), 0) AS BIGINT) FROM ledger WHERE account_id = ?1) AS balance,
                (SELECT CAST(COALESCE(SUM(hold_cents), 0) AS BIGINT) FROM calls WHERE account_id = ?1 AND status IN ('queued', 'dialing', 'in_progress')) AS held`,
      )
      .bind(account.id)
      .first<{ balance: number; held: number }>(),
    calls(c.env.DB).list(account.id, 50),
    n.views(account.id),
    n.pendingViews(account.id),
    n.ownViews(account.id),
    n.offers(),
    reloadOf(c.env.DB, account.id),
    ownerKey(c, account),
    profiles(c.env.DB).get(account.id),
    usageView(c.env, account.id, 30),
    textInboxes(c.env.DB, account.id),
  ]);
  const balance = summary?.balance ?? 0;
  const held = { cents: summary?.held ?? 0 };
  const autoTopup = autoTopupOfAccount(account);
  return c.html(
    <AccountPage
      account={account}
      balanceCents={balance}
      pricePerMinuteCents={zdrPrice(pricePerMinute(c.env), account.zdr)}
      zdrPricePerMinuteCents={zdrPrice(pricePerMinute(c.env), 1)}
      numbers={owned}
      inboxes={inboxes}
      pendingNumbers={pending}
      ownNumbers={own}
      offers={offers}
      reload={reload}
      autoTopup={autoTopup}
      calls={rows.map((r) => callView(r, []))}
      apiKey={key}
      agentPrompt={accountPrompt(origin(c), key)}
      installPrompt={installPrompt(origin(c), key)}
      profile={profile}
      usage={usage}
      heldCents={held?.cents ?? 0}
      callCategories={catalog('agents').categories}
      callForm={errors.callForm}
      password={errors.password}
      {...errors}
    />,
    errors.error || errors.numberError || errors.ownNumberError || errors.profileProblems || errors.callForm || errors.password?.error ? 400 : 200,
  );
}

pub.get('/account', (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 302);
  const password = c.req.query('password') === 'set' ? { notice: 'website password set. you can now sign in at call4me/login with your email and password.' } : undefined;
  return accountPage(c, account, password ? { password } : {});
});

pub.post('/account/funds', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 302);
  const form = await c.req.formData();
  try {
    const url = await topups(c.env.DB, stripeFor(c)).checkout({ amountCents: parseAmountCents(field(form, 'amount', 20)), monthly: form.get('monthly') === 'on', origin: origin(c), account, from: visitor(c) });
    return c.redirect(url, 303);
  } catch (err) {
    if (err instanceof TopupError) return accountPage(c, account, { error: err.message });
    throw err;
  }
});

pub.post('/account/numbers', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 302);
  const form = await c.req.formData();
  try {
    await outlive(c.executionCtx, numbers(c.env).buy(account, { country: field(form, 'country', 2) }));
    return c.redirect('/account', 303);
  } catch (err) {
    if (err instanceof NumberError) return accountPage(c, account, { numberError: err.message });
    throw err;
  }
});

pub.post('/account/numbers/release', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 302);
  const form = await c.req.formData();
  try {
    await outlive(c.executionCtx, numbers(c.env).release(account, field(form, 'number', 40)));
    return c.redirect('/account', 303);
  } catch (err) {
    if (err instanceof NumberError) return accountPage(c, account, { numberError: err.message });
    throw err;
  }
});

pub.post('/account/numbers/own', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 302);
  const form = await c.req.formData();
  try {
    await numbers(c.env).startVerification(account, { number: field(form, 'number', 40), method: field(form, 'method', 4) === 'call' ? 'call' : 'sms' });
    return c.redirect('/account', 303);
  } catch (err) {
    if (err instanceof NumberError) return accountPage(c, account, { ownNumberError: err.message });
    throw err;
  }
});

pub.post('/account/numbers/own/verify', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 302);
  const form = await c.req.formData();
  const code = confirmVerificationInput.safeParse({ code: field(form, 'code', 40).replace(/[\s-]/g, '') });
  if (!code.success) return accountPage(c, account, { ownNumberError: 'code: the letters and digits you received' });
  try {
    await numbers(c.env).confirmVerification(account, field(form, 'number', 40), code.data.code);
    return c.redirect('/account', 303);
  } catch (err) {
    if (err instanceof NumberError) return accountPage(c, account, { ownNumberError: err.message });
    throw err;
  }
});

pub.post('/account/numbers/own/remove', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 302);
  const form = await c.req.formData();
  try {
    await numbers(c.env).removeOwn(account, field(form, 'number', 40));
    return c.redirect('/account', 303);
  } catch (err) {
    if (err instanceof NumberError) return accountPage(c, account, { ownNumberError: err.message });
    throw err;
  }
});

/** Every field is in the form, so an emptied field is removed, as in call4me_save_profile. */
const manualPlaceCall = placeCallInput('agents');

/** The manual call form on the account page: same validation and caller as the MCP/REST call tools. */
pub.post('/account/calls', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  const form = await c.req.formData();
  const draft = callFormDraft(form);
  const parsed = callInputFromDraft(draft);
  if (parsed.error) return accountPage(c, account, { callForm: { error: parsed.error, draft } });
  const input = manualPlaceCall.safeParse(parsed.raw);
  if (!input.success) return accountPage(c, account, { callForm: { error: z.prettifyError(input.error), draft } });
  try {
    const row = await outlive(c.executionCtx, placeCall(c.env, origin(c), account, input.data, 'agents', { channel: 'web' }));
    return c.redirect(`/account/calls/${row.id}`, 303);
  } catch (err) {
    if (err instanceof CallError || err instanceof NumberError || err instanceof ProfileError) return accountPage(c, account, { callForm: { error: err.message, draft } });
    throw err;
  }
});

/** Create a signed, expiring call link for a browser or Instinct to open. */
pub.post('/account/call-link', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  const form = await c.req.formData();
  const draft = callFormDraft(form);
  const parsed = callInputFromDraft(draft);
  if (parsed.error) return c.json({ error: parsed.error }, 400);
  const input = manualPlaceCall.safeParse(parsed.raw);
  if (!input.success) return c.json({ error: z.prettifyError(input.error) }, 400);
  const { token, expiresAt } = await signCallLink(c.env.BETTER_AUTH_SECRET, account.id, input.data);
  await recordEvent(c.env, { accountId: account.id, name: 'call_link_created', surface: 'web' });
  return c.json({ url: `${origin(c)}/account/call-link?t=${encodeURIComponent(token)}`, expires_at: new Date(expiresAt).toISOString() });
});

/** Short opaque entry for an approved call link: sign in if needed, then place the signed request once. */
pub.get('/i/:token', async (c) => {
  const token = c.req.param('token');
  if (!c.get('account')) return c.redirect(`/login?next=${encodeURIComponent(`/i/${token}`)}`, 303);
  return c.redirect(`/account/call-link?t=${encodeURIComponent(token)}&go=1`, 303);
});

/** Open a signed call link: places the call once (the token is the idempotency key), then redirects to the call page. */
pub.get('/account/call-link', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect(`/login?next=${encodeURIComponent('/account')}`, 303);
  const token = c.req.query('t') ?? '';
  const verified = await verifyCallLink(c.env.BETTER_AUTH_SECRET, token);
  if (!verified || verified.accountId !== account.id) {
    return c.html(<MessagePage title="call link expired" message="this call link is invalid or expired. create a new one from your account page." signedIn />, 400);
  }
  const input = manualPlaceCall.safeParse(verified.raw);
  if (!input.success) return c.html(<MessagePage title="call not placed" message={z.prettifyError(input.error)} signedIn />, 400);
  if (c.req.query('go') !== '1') {
    return c.html(
      <InstinctCallLinkPage
        url={`/account/call-link?t=${encodeURIComponent(token)}&go=1`}
        business={input.data.business}
        to={input.data.to}
        goal={input.data.goal}
        category={input.data.category}
        details={input.data.details ? JSON.stringify(input.data.details) : undefined}
        expiresAt={new Date(verified.expiresAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'}
      />,
    );
  }
  try {
    const idempotency = { key: `call-link:${token.split('.')[1]}`, fingerprint: await fingerprintOf(input.data) };
    const row = await outlive(c.executionCtx, placeCall(c.env, origin(c), account, input.data, 'agents', { idempotency, channel: 'link' }));
    return c.redirect(`/account/calls/${row.id}`, 303);
  } catch (err) {
    if (err instanceof IdempotentReplay && err.sameRequest) return c.redirect(`/account/calls/${err.row.id}`, 303);
    if (err instanceof CallError || err instanceof NumberError || err instanceof ProfileError) return c.html(<MessagePage title="call not placed" message={err.message} signedIn />, 400);
    throw err;
  }
});

/** Set a website password for the signed-in account (Google/X accounts start without one). */
pub.post('/account/password', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  const password = field(await c.req.formData(), 'password', 200);
  if (password.length < 8) return accountPage(c, account, { password: { error: 'use a password of at least 8 characters' } });
  try {
    await createAuth(c).api.setPassword({ body: { newPassword: password }, headers: c.req.raw.headers });
    await recordEvent(c.env, { accountId: account.id, name: 'password_set', surface: 'web' });
    return c.redirect('/account?password=set#password', 303);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const error = /already/i.test(message) ? 'this account already has a password; use your existing one' : 'could not set the password. try again.';
    return accountPage(c, account, { password: { error } });
  }
});

pub.post('/account/profile', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  const form = await c.req.formData();
  const changes = Object.fromEntries((Object.keys(PROFILE_FIELDS) as ProfileKey[]).filter((k) => form.has(k)).map((k) => [k, field(form, k, Infinity)]));
  try {
    await profiles(c.env.DB).update(account.id, changes);
    await recordEvent(c.env, { accountId: account.id, name: 'profile_saved', surface: 'web', props: { fields: Object.keys(changes).filter((k) => changes[k as ProfileKey]?.trim()).length } });
    return c.redirect('/account#profile', 303);
  } catch (err) {
    // The form comes back as it was sent, so nothing typed is lost to a refusal.
    if (err instanceof ProfileError) return accountPage(c, account, { profileProblems: err.problems, profileDraft: changes });
    throw err;
  }
});

pub.post('/account/profile/clear', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  await profiles(c.env.DB).clear(account.id);
  await recordEvent(c.env, { accountId: account.id, name: 'profile_cleared', surface: 'web' });
  return c.redirect('/account#profile', 303);
});

pub.post('/account/found-via', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  const answer = field(await c.req.formData(), 'found_via', 300);
  if (answer) {
    await accounts(c.env.DB).saveFoundVia(account.id, answer);
    await recordEvent(c.env, { accountId: account.id, name: 'found_via_submitted', surface: 'web', props: { answered: true, length: answer.length } });
  }
  return c.redirect('/account', 303);
});

pub.post('/account/zdr', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  const zdrOn = field(await c.req.formData(), 'on', 1) === '1';
  await accounts(c.env.DB).setZdr(account.id, zdrOn);
  await recordEvent(c.env, { accountId: account.id, name: 'zdr_toggled', surface: 'web', props: { on: zdrOn } });
  return c.redirect('/account#zdr', 303);
});

pub.post('/account/answering', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  const answerOn = field(await c.req.formData(), 'on', 1) === '1';
  await accounts(c.env.DB).setAnswerCalls(account.id, answerOn);
  await recordEvent(c.env, { accountId: account.id, name: 'answering_toggled', surface: 'web', props: { on: answerOn } });
  return c.redirect('/account#answering', 303);
});

pub.post('/account/incoming-emails', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  const emailsOn = field(await c.req.formData(), 'on', 1) === '1';
  await accounts(c.env.DB).setIncomingCallEmails(account.id, emailsOn);
  await recordEvent(c.env, { accountId: account.id, name: 'incoming_email_toggled', surface: 'web', props: { on: emailsOn } });
  return c.redirect('/account#answering', 303);
});

/**
 * Auto top-up on, changed or off. Turning it on with no saved card, or after a declined one,
 * goes to Stripe to save a card first (services/auto-topups.ts); the settings are kept either way.
 */
pub.post('/account/auto-topup', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  const form = await c.req.formData();
  const t = autoTopups(c.env.DB, stripeFor(c));
  if (field(form, 'on', 1) === '0') {
    await t.off(account.id);
    await recordEvent(c.env, { accountId: account.id, name: 'auto_topup_disabled', surface: 'web' });
    return c.redirect('/account#auto-topup', 303);
  }
  try {
    const cents = parseAmountCents(field(form, 'amount', 20));
    const below = parseBelowCents(field(form, 'below', 20));
    await t.set(account.id, cents, below);
    await recordEvent(c.env, { accountId: account.id, name: 'auto_topup_enabled', surface: 'web', props: { cents, below_cents: below, new_card: form.get('new_card') === '1' } });
  } catch (err) {
    if (err instanceof TopupError) return accountPage(c, account, { autoTopupError: err.message });
    throw err;
  }
  const current = await t.get(account.id);
  if (!current.card || current.error || form.get('new_card') === '1') {
    await recordEvent(c.env, { accountId: account.id, name: 'auto_topup_card_checkout', surface: 'web' });
    return c.redirect(await t.saveCardCheckout(account, origin(c)), 303);
  }
  return c.redirect('/account#auto-topup', 303);
});

pub.get('/account/auto-topup/saved', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 302);
  const sessionId = c.req.query('session_id');
  if (sessionId) await autoTopups(c.env.DB, stripeFor(c)).cardSaved(sessionId, account.id);
  return c.redirect('/account#auto-topup', 302);
});

pub.post('/account/reload/stop', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 302);
  await topups(c.env.DB, stripeFor(c)).stopReload(account.id);
  await recordEvent(c.env, { accountId: account.id, name: 'reload_cancelled', surface: 'web' });
  return c.redirect('/account', 303);
});

pub.get('/account/calls/:id', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 302);
  const db = calls(c.env.DB);
  try {
    const row = await db.forAccount(account.id, c.req.param('id'));
    const call = callView(row, await db.questions(row.id));
    const recordings = ACTIVE.includes(row.status) ? { state: 'live' as const } : await recordingsFor(c, account, row.id);
    return c.html(<CallPage call={call} recordings={recordings} agentPrompt={callPrompt(origin(c), await ownerKey(c, account), call.id, call.business)} />);
  } catch (err) {
    if (err instanceof CallError) return c.html(<MessagePage title="not found" message="no such call on this account." signedIn />, 404);
    throw err;
  }
});

/**
 * The call page's hang up button: the same hang-up as call4me_hang_up and the Instinct page. Until
 * Dec 30, 2026 the page had no way to end a call, and a user whose call sat on a hotel's hold line
 * could only email us while it ran to its 30 minute limit. A call that ended before the click just
 * shows its ended state.
 */
pub.post('/account/calls/:id/hang-up', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  const id = c.req.param('id');
  if (!account) return c.redirect(`/login?next=${encodeURIComponent(`/account/calls/${id}`)}`, 303);
  try {
    await outlive(c.executionCtx, hangUp(c.env, account.id, id, 'site'));
  } catch (err) {
    if (!(err instanceof CallError)) throw err;
    if (err.status === 404) return c.html(<MessagePage title="not found" message="no such call on this account." signedIn />, 404);
  }
  return c.redirect(`/account/calls/${id}`, 303);
});

/** A finished call's recordings for its page. A provider failure is shown on the page, not hidden. */
async function recordingsFor(c: AppContext, account: Account, callId: string): Promise<CallRecordings> {
  try {
    return { state: 'ready', recordings: (await getCallRecordings(c.env, account.id, callId)).recordings };
  } catch (err) {
    if (err instanceof CallError) throw err;
    console.error('recording lookup failed', err instanceof Error ? err.name : 'unknown error');
    return { state: 'failed' };
  }
}

/**
 * One recording's audio, for the call page's player and links. Provider links expire in minutes,
 * so each request looks the recording up again (ownership checked first) and redirects to a fresh one.
 */
pub.get('/account/calls/:id/recordings/:recording/:format{mp3|wav}', async (c) => {
  const account = c.get('account');
  const { id, recording, format } = c.req.param();
  if (!account) return c.redirect(`/login?next=${encodeURIComponent(`/account/calls/${id}`)}`, 302);
  c.header('cache-control', 'private, no-store');
  try {
    const url = await recordingUrl(c.env, account.id, id, recording, format as 'mp3' | 'wav');
    if (!url) return c.html(<MessagePage title="not found" message="no such recording on this call." signedIn />, 404);
    return c.redirect(url, 302);
  } catch (err) {
    if (err instanceof CallError) return c.html(<MessagePage title={err.status === 404 ? 'not found' : 'not yet'} message={err.status === 404 ? 'no such call on this account.' : err.message} signedIn />, err.status === 404 ? 404 : 409);
    console.error('recording lookup failed', err instanceof Error ? err.name : 'unknown error');
    return c.html(<MessagePage title="try again" message="the recording could not be retrieved right now. try again in a moment." signedIn />, 502);
  }
});

/**
 * A recording link an agent or the API handed out (linkedRecordings): plays without signing in until
 * it expires. One that was miscopied or is too old says so and points at the call page.
 */
pub.get('/recordings/:call/:recording/:file', async (c) => {
  const { call, recording, file } = c.req.param();
  const [, expires, signature, format] = /^([0-9a-z]+)-([0-9a-f]+)\.(mp3|wav)$/.exec(file) ?? [];
  try {
    const audio = format ? await linkedAudio(c.env, { callId: call, recordingId: recording, expires, signature, format: format as 'mp3' | 'wav' }, c.req.header('range')) : null;
    if (audio) {
      for (const [name, value] of Object.entries(UNLISTED)) audio.headers.set(name, value);
      return audio;
    }
    return c.html(<MessagePage title="this recording link no longer works" message="recording links expire after an hour, and a link that lost a character when it was copied doesn't open either. ask your assistant for a new one, or sign in and play the recording from the call's page under your account." signedIn={signedIn(c)} />, 410, UNLISTED);
  } catch (err) {
    console.error('recording link failed', err instanceof Error ? err.name : 'unknown error');
    return c.html(<MessagePage title="try again" message="the recording could not be retrieved right now. try again in a moment." signedIn={signedIn(c)} />, 502);
  }
});

/** A new API key for key-in-URL MCP clients; the old one stops working. Shown once. */
pub.post('/account/key', async (c) => {
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/account', 303);
  const key = await accounts(c.env.DB).rotateKey(account.id, c.env.BETTER_AUTH_SECRET);
  c.header('cache-control', 'private, no-store');
  return c.html(<NewKeyPage apiKey={key} installPrompt={installPrompt(origin(c), key)} />);
});

/**
 * The welcome email's add-credits link (/add/<account>-<signature>). GET only shows a page that
 * posts itself: mail scanners open every link, and a Stripe session per scan would pile up
 * abandoned checkouts. The POST starts the checkout for the signed account, so the credits land
 * there whatever email is used at Stripe.
 */
const invalidAddLink = (c: AppContext) =>
  c.html(<MessagePage title="link not valid" message="this add-credits link is not valid. you can add credits at call4.me." />, 400);

pub.get('/add/:code', async (c) => {
  const accountId = await addCreditsAccount(c.env.BETTER_AUTH_SECRET, c.req.param('code'));
  if (!accountId) return invalidAddLink(c);
  c.header('cache-control', 'private, no-store');
  const path = await addCreditsPath(c.env.BETTER_AUTH_SECRET, accountId);
  const promotionCode = c.req.query('promo')?.trim();
  return c.html(<AddCreditsPage path={promotionCode ? `${path}?promo=${encodeURIComponent(promotionCode)}` : path} />);
});

pub.post('/add/:code', async (c) => {
  const accountId = await addCreditsAccount(c.env.BETTER_AUTH_SECRET, c.req.param('code'));
  const account = accountId ? await accounts(c.env.DB).byId(accountId) : null;
  if (!account) return invalidAddLink(c);
  try {
    const url = await topups(c.env.DB, stripeFor(c)).checkout({ amountCents: MIN_TOPUP_CENTS, monthly: true, adjustable: true, origin: origin(c), account, promotionCode: c.req.query('promo'), from: visitor(c) });
    return c.redirect(url, 303);
  } catch (err) {
    if (err instanceof TopupError) return c.html(<MessagePage title="discount code not valid" message={err.message} />, 400);
    throw err;
  }
});

/**
 * An account's add-credits link, for an email Nick sends by hand: a bonus offer carries a link to
 * pay through (npm run bonus). Signed here because only production holds BETTER_AUTH_SECRET.
 * OPS_SECRET bearers only, as the voice Worker's /voice/reset takes SESSION_RESET_SECRET; without
 * it the route doesn't exist.
 */
pub.get('/ops/add-link/:account', async (c) => {
  if (!c.env.OPS_SECRET) return c.notFound();
  if (!safeEqual(c.req.header('authorization') ?? '', `Bearer ${c.env.OPS_SECRET}`)) return c.text('forbidden', 403);
  const account = await accounts(c.env.DB).byId(c.req.param('account'));
  if (!account) return c.text('no such account', 404);
  c.header('cache-control', 'private, no-store');
  return c.json({ url: `https://${c.env.CANONICAL_HOST}${await addCreditsPath(c.env.BETTER_AUTH_SECRET, account.id)}` });
});

/**
 * Remove an account's saved cards (and Link) from Stripe when its owner asks us to forget them
 * (npm run forget-cards). Production alone holds the live Stripe key, so this lives here, for
 * OPS_SECRET bearers only, like /ops/add-link.
 */
pub.post('/ops/forget-cards/:account', async (c) => {
  if (!c.env.OPS_SECRET) return c.notFound();
  if (!safeEqual(c.req.header('authorization') ?? '', `Bearer ${c.env.OPS_SECRET}`)) return c.text('forbidden', 403);
  const account = await accounts(c.env.DB).byId(c.req.param('account'));
  if (!account) return c.text('no such account', 404);
  c.header('cache-control', 'private, no-store');
  try {
    return c.json({ removed: await autoTopups(c.env.DB, stripeFor(c)).forgetCards(account.id) });
  } catch (err) {
    if (err instanceof TopupError) return c.text(err.message, 409);
    throw err;
  }
});

// Email unsubscribe. GET only shows a confirm button: mail scanners open every link in an
// email, so the opt-out itself is a POST.
pub.get('/unsubscribe', async (c) => {
  const a = c.req.query('a') ?? '';
  const s = c.req.query('s') ?? '';
  const token = c.req.query('token') ?? '';
  const valid = (s && await validUnsubscribe(c.env.BETTER_AUTH_SECRET, a, s)) || await validCampaignUnsubscribe(c.env.DB, a, token);
  if (!valid) return c.html(<MessagePage title="link not valid" message="this unsubscribe link is not valid." />, 400);
  return c.html(<UnsubscribePage accountId={a} sig={s} token={token} />);
});

// Mail apps' one-click unsubscribe (RFC 8058) POSTs List-Unsubscribe=One-Click to the link
// itself, so the ids come from its query string when the form doesn't carry them.
pub.post('/unsubscribe', async (c) => {
  const form = await c.req.formData();
  const param = (name: string, max: number) => field(form, name, max) || (c.req.query(name) ?? '').trim().slice(0, max);
  const a = param('a', 100);
  const s = param('s', 200);
  const token = param('token', 200);
  const valid = (s && await validUnsubscribe(c.env.BETTER_AUTH_SECRET, a, s)) || await validCampaignUnsubscribe(c.env.DB, a, token);
  if (!valid) return c.html(<MessagePage title="link not valid" message="this unsubscribe link is not valid." />, 400);
  await c.env.DB.prepare(`UPDATE accounts SET email_opt_out = 1 WHERE id = ?`).bind(a).run();
  await recordEvent(c.env, { accountId: a, name: 'email_unsubscribed' });
  return c.html(<MessagePage title="unsubscribed" message="you won't get these emails anymore. your account and credits are unchanged." />);
});

pub.get('/rules', async (c) => c.html(<RulesPage signedIn={signedIn(c)} pricePerMinuteCents={pricePerMinute(c.env)} countries={await numbers(c.env).offers()} agentPrompt={rulesPrompt(origin(c), await viewerKey(c))} />));
pub.get('/privacy', async (c) => c.html(<PrivacyPage signedIn={signedIn(c)} agentPrompt={privacyPrompt(origin(c), await viewerKey(c))} />));
pub.get('/terms', async (c) => c.html(<TermsPage signedIn={signedIn(c)} agentPrompt={termsPrompt(origin(c), await viewerKey(c))} />));
pub.get('/about', (c) => c.html(<AboutPage signedIn={signedIn(c)} />));
pub.get('/pricing', (c) => c.html(<PricingPage signedIn={signedIn(c)} pricePerMinuteCents={pricePerMinute(c.env)} />));
pub.get('/support', async (c) => c.html(<SupportPage signedIn={signedIn(c)} agentPrompt={supportPrompt(origin(c), await viewerKey(c))} />));
