// Must stay the first import: see zod-first.ts.
import './zod-first';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';
import { canonicalRedirect, visitor, type AppEnv } from './lib/context';
import { directoryMcp, mcp, mcpAtRestApi } from './routes/mcp';
import { pub } from './routes/public';
import { sms } from './routes/sms';
import { textApi, texts } from './routes/texts';
import { ivrProbe } from './routes/ivr-probe';
import { authRoutes } from './routes/auth';
import { instinct } from './routes/instinct';
import { adminEmails, AuthUnavailable, mountAuth, sessionAccount, unavailable } from './lib/auth';
import { approxTokens, htmlToMarkdown, prefersMarkdown } from './lib/markdown';
import { webhooks } from './routes/webhooks';
import { webhookApi, webhookSettings } from './routes/call-webhooks';
import { deliverCallWebhooks } from './services/call-webhooks';
import { og } from './routes/og';
import { agent } from './routes/agent';
import { a2a } from './routes/a2a';
import { apiRoot } from './routes/api-root';
import { x402Calls } from './routes/x402-calls';
import { recordings } from './routes/recordings';
import { numberRoutes } from './routes/numbers';
import { callRoutes } from './routes/calls';
import { discovery } from './routes/discovery';
import { DIRECTORY_SERVERS, siteUrl } from './lib/auth-options';
import { API_CATALOG_LINK, API_CATALOG_MEDIA_TYPE, buildApiCatalog } from './lib/discovery';
import { MessagePage } from './views/public';
import { makeMessenger } from './lib/messaging';
import { runDrip } from './services/drip';
import { placeDueCalls } from './services/scheduled';
import { failNeverDialed, settleLost } from './services/dialer';
import { purgeZdrCalls } from './services/zdr';
import { warnLowCreditHolds } from './services/low-credits';
import { emailLowBalanceRefusals } from './services/low-balance';
import { chargeAutoTopups } from './services/auto-topups';
import { emailIncomingCalls } from './services/incoming-emails';
import { numbers } from './services/numbers';
import { notifySignups } from './services/signups';
import { notifyPayments } from './services/payments';
import { grantTopupBonuses } from './services/topup-bonuses';
import { submitIndexNow } from './services/indexnow';
import { syncFirstOrionNumbers } from './services/first-orion';
import { reconcileTextNumbers } from './services/text-provisioning';
import { sitemapEntries } from './lib/discovery';
import { blog, posts } from './routes/blog';
import { admin } from './routes/admin';
import { BlogError } from './services/blog';
import { exampleAudio } from './lib/example-audio';
import { analytics, emailHashOf } from './services/analytics';
import { aiCrawlerOf, firstTouchCookie, firstTouchOf, firstTouchSetCookie, isCrawler } from './lib/first-touch';
import { recordEvent } from './services/events';
import { redditConversions, redditCookies, redditVisitCookie, redditVisitOf, saveRedditVisit } from './lib/reddit';
import { metaConversions } from './lib/meta';
import { siteData } from './routes/site-data';
import { errorText } from './lib/errors';
import { apiLog } from './lib/api-log';
import { closeDatabase, primeDatabase, waitWritable, withPostgres } from './lib/db';

const app = new Hono<AppEnv>();

// Lets the page layout read the signed-in account (GA's user_id, Meta's external_id) and the Pixel id without every page passing them.
app.use('*', contextStorage());

// During a zero-downtime database cutover, read the control row once per request and hold writes
// while the gate is closed. Reads keep being served from D1 until the flip.
app.use('*', async (c, next) => {
  const mode = await primeDatabase(c.env as Env & { HYPERDRIVE?: { connectionString?: string } });
  if (mode === 'gate' && !['GET', 'HEAD'].includes(c.req.method)) {
    if (!(await waitWritable(c.env as Env & { HYPERDRIVE?: { connectionString?: string } }))) {
      return c.text('database is finishing a short migration; retry in a few seconds', { status: 503, headers: { 'retry-after': '5' } });
    }
  }
  await next();
});

// Permanent aliases for broken external links (Ahrefs broken-backlinks, December 30, 2026):
// Postman links /mcp/, Fazier and TalkNexus link /examples., and shouldiuse.io links /security.
for (const [from, to] of [['/mcp/', '/mcp'], ['/examples.', '/examples'], ['/security', '/privacy']] as const) {
  app.on(['GET', 'HEAD'], from, (c) => c.redirect(`${to}${new URL(c.req.url).search}`, 301));
}

// Pages answer on the canonical host; workers.dev and legacy hosts redirect there.
app.use('*', async (c, next) => {
  const to = canonicalRedirect(new URL(c.req.url), c.env);
  if (to) return c.redirect(to, 301);
  await next();
  // ?live=1 forces the dynamic server instead of the static asset; keep crawlers on the canonical URL.
  if (c.req.query('live') !== undefined && !c.res.headers.has('x-robots-tag')) c.header('x-robots-tag', 'noindex, follow');
});

// A Reddit click is recorded on the server before any browser script runs. The 90-day first-party
// cookie carries the latest paid visit through sign-in and Checkout; every visit remains in D1.
app.use('*', async (c, next) => {
  let visitId = redditVisitCookie(c.req.header('cookie'));
  const visit = c.req.method === 'GET' ? redditVisitOf(new URL(c.req.url), c.req.raw.headers) : null;
  if (visit) {
    await saveRedditVisit(c.env.DB, visit);
    visitId = visit.id;
  }
  c.set('redditVisitId', visitId);
  await next();
  if (visit) for (const value of redditCookies(visit)) c.header('set-cookie', value, { append: true });
});

// A browser's first page records where it came from (lib/first-touch.ts), so checkouts and
// accounts can say so to GA even when gtag is blocked.
app.use('*', async (c, next) => {
  await next();
  if (c.req.method !== 'GET' || c.res.status !== 200 || !(c.res.headers.get('content-type') ?? '').includes('text/html')) return;
  if (isCrawler(c.req.header('user-agent')) || firstTouchCookie(c.req.header('cookie'))) return;
  const touch = firstTouchOf(new URL(c.req.url), c.req.header('referer'));
  if (touch) c.header('set-cookie', firstTouchSetCookie(touch), { append: true });
});

// The asset binding returns complete files. Supply ranges for the reviewed audio only:
// the example calls (also embedded in blog posts), the voice samples, and the other blog recordings.
for (const path of ['/static/examples/:file{[a-z0-9-]+\\.mp3}', '/static/blog/:file{[a-z0-9-]+\\.mp3}', '/static/voices/:file{[a-z-]+\\.mp3}']) {
  app.on(['GET', 'HEAD'], path, async (c) => {
    const request = new Request(c.req.raw, { method: 'GET' });
    request.headers.delete('range');
    request.headers.delete('if-range');
    return exampleAudio(c.req.raw, await c.env.ASSETS.fetch(request));
  });
}
app.get('/static/*', (c) => c.env.ASSETS.fetch(c.req.raw));
app.get('/favicon.svg', (c) => c.env.ASSETS.fetch(c.req.raw));
// Link-preview cards (lib/pages.ts).
app.route('/og', og);

app.route('/webhooks', webhooks);
app.route('/', ivrProbe);
// robots.txt, sitemap, llms.txt, auth.md, agent cards, and the root-level OAuth discovery
// documents; ahead of mountAuth so the root documents are ours, not the auth plugin's.
app.route('/', agent);
app.route('/', a2a);
// An MCP client set up with /api/calls is served there; one at any other REST URL is told where the MCP server is (routes/mcp.tsx).
app.use('/api/*', mcpAtRestApi);
// Each signed-in API request logs its outcome, a refusal with its error (lib/api-log.ts).
app.use('/api/*', apiLog);
app.route('/', apiRoot);
app.route('/', x402Calls);
app.route('/', recordings);
app.route('/', numberRoutes);
app.route('/', callRoutes);
app.route('/', webhookApi);
app.route('/', textApi);
app.route('/.well-known', discovery);
// RFC 9727 API catalog, advertised from the home page's Link header (below).
app.on(['GET', 'HEAD'], '/.well-known/api-catalog', (c) =>
  c.body(JSON.stringify(buildApiCatalog(siteUrl(new URL(c.req.url).origin)), null, 2) + '\n', 200, {
    'content-type': API_CATALOG_MEDIA_TYPE,
    'cache-control': 'public, max-age=300',
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
    link: API_CATALOG_LINK,
  }),
);
// better-auth's endpoints and the other OAuth discovery documents need no account.
mountAuth(app);

// Markdown for agents: a page requested with `Accept: text/markdown` comes back as markdown.
app.use('*', async (c, next) => {
  await next();
  if (c.req.method !== 'GET' || !prefersMarkdown(c.req.header('accept'))) return;
  const type = c.res.headers.get('content-type') ?? '';
  if (!type.includes('text/html') || c.res.status >= 300) return;
  const md = htmlToMarkdown(await c.res.text(), c.req.url);
  const headers = new Headers(c.res.headers);
  headers.set('content-type', 'text/markdown; charset=utf-8');
  headers.set('x-markdown-tokens', String(approxTokens(md)));
  headers.set('vary', 'Accept');
  headers.delete('content-length');
  c.res = new Response(md, { status: c.res.status, headers });
});

// The MCP endpoint authenticates each request itself (OAuth token or key), not by cookie.
app.route('/mcp', mcp);
for (const s of DIRECTORY_SERVERS) app.route(s.path, directoryMcp(s.path, s.surface));

app.use('*', async (c, next) => {
  const account = await sessionAccount(c);
  c.set('account', account);
  c.set('gaEmailHash', account ? await emailHashOf(account) : null);
  if (account) c.executionCtx.waitUntil(analytics(c.env).seen(account, visitor(c)));
  await next();
});

// First-party visit, AI/markdown fetch and page analytics. Recorded on the server so ad blockers,
// crawlers and answer engines are visible in analytics_events, not only in browser GA.
app.use('*', async (c, next) => {
  await next();
  if ((c.req.method !== 'GET' && c.req.method !== 'HEAD') || c.res.status !== 200) return;
  const type = c.res.headers.get('content-type') ?? '';
  const html = type.includes('text/html');
  const markdown = type.includes('text/markdown');
  if (!html && !markdown) return;
  const path = new URL(c.req.url).pathname;
  const ua = c.req.header('user-agent');
  const markdownRequested = markdown || prefersMarkdown(c.req.header('accept') ?? '');
  const ai = aiCrawlerOf(ua);
  const accountId = c.get('account')?.id ?? null;
  if (ai || markdownRequested) {
    c.executionCtx.waitUntil(recordEvent(c.env, { accountId, name: 'ai_fetch', surface: 'ai', props: { path, agent: ai ?? 'markdown', markdown: markdownRequested, tokens: Number(c.res.headers.get('x-markdown-tokens')) || undefined } }));
  }
});

// Advertise the API catalog from the site root, as RFC 9727 section 3 suggests.
app.use('/', async (c, next) => {
  await next();
  c.header('link', API_CATALOG_LINK);
});

app.route('/', authRoutes);
app.route('/instinct', instinct);
app.route('/api/site-data', siteData);
app.route('/blog/site-data', siteData);
app.route('/blog', blog);
app.route('/admin', admin);
app.route('/', sms);
app.route('/', texts);
app.route('/', webhookSettings);
app.route('/', pub);

app.notFound((c) => c.html(<MessagePage title="not found" message="that page does not exist." signedIn={Boolean(c.get('account'))} />, 404));

app.onError((err, c) => {
  // The blog's own refusals (no such post, a used link, already a supporter) are shown as they are.
  if (err instanceof BlogError) return c.html(<MessagePage title={err.status === 404 ? 'not found' : 'that did not work'} message={err.message} signedIn={Boolean(c.get('account'))} />, err.status);
  // A REST credential the database couldn't check (lib/auth.ts bearerAccount): try again shortly, not a 500.
  if (err instanceof AuthUnavailable) {
    console.warn('api credential not checked', err.message);
    return unavailable(false);
  }
  console.error('unhandled', errorText(err));
  return c.html(<MessagePage title="something broke" message="try again in a moment." />, 500);
});

/** The cron in wrangler.jsonc that dials scheduled calls. */
const EVERY_MINUTE = '* * * * *';

export default {
  async fetch(request, rawEnv, ctx) {
    const env = withPostgres(rawEnv);
    const response = await app.fetch(request, env, ctx);
    ctx.waitUntil(closeDatabase(env as Env & { HYPERDRIVE?: { connectionString?: string } }));
    return response;
  },
  // Every minute, scheduled calls that came due (services/scheduled.ts), the content of zero data
  // retention calls an hour after they end and calls deleted on request (services/zdr.ts), and the email to add credits for a call
  // on hold that is about to run out of them (services/low-credits.ts), the one to an account refused a call for
  // its balance (services/low-balance.ts), auto top-ups for balances under their threshold (services/auto-topups.ts), and the one for each call answered on an account's numbers when it asked
  // for them (services/incoming-emails.ts), and Nick's payment and signup notices. Every 15 minutes, number
  // renewals, free numbers on idle accounts and numbers waiting on the carrier (services/numbers.ts), calls that never dialed
  // or whose hangup was lost (services/dialer.ts), IndexNow pings for new or changed pages
  // (services/indexnow.ts), First Orion Business Registration sync (services/first-orion.ts), and the
  // signup drip (services/drip.ts), which is off while DRIP_START is empty.
  async scheduled(event, rawEnv, ctx) {
    const env = withPostgres(rawEnv);
    const tasks: Promise<unknown>[] = [];
    const defer = (p: Promise<unknown>) => {
      const tracked = p.catch((err) => console.error('scheduled task failed', errorText(err)));
      tasks.push(tracked);
      ctx.waitUntil(tracked);
    };
    const finish = () => ctx.waitUntil(Promise.allSettled(tasks).then(() => closeDatabase(env as Env & { HYPERDRIVE?: { connectionString?: string } })));
    if (event.cron === EVERY_MINUTE) {
      defer(deliverCallWebhooks(env));
      defer(placeDueCalls(env).then((r) => (r.placed || r.failed || r.missed) && console.log('scheduled calls', JSON.stringify(r))));
      defer(purgeZdrCalls(env).then((n) => n && console.log('zero data retention calls purged', n)));
      defer(warnLowCreditHolds(env).then((n) => n && console.log('low credit hold emails sent', n)));
      defer(emailLowBalanceRefusals(env).then((n) => n && console.log('low balance emails sent', n)));
      defer(chargeAutoTopups(env).then((r) => (r.paid || r.failed || r.pending) && console.log('auto top-ups', JSON.stringify(r))));
      defer(emailIncomingCalls(env).then((n) => n && console.log('incoming call emails sent', n)));
      defer(grantTopupBonuses(env).then((n) => n && console.log('top-up bonuses granted', n)));
      // Every minute, so Nick hears about a payment or a signup as it lands. Signups ran every
      // 15 minutes until Dec 30, 2026, and reached him up to 15 minutes after they happened.
      const messenger = makeMessenger(env);
      const origin = `https://${env.CANONICAL_HOST}`;
      defer(notifyPayments({ db: env.DB, messenger, to: adminEmails(env), origin }).then((r) => (r.sent || r.failed) && console.log('payment notices', JSON.stringify(r))));
      defer(notifySignups({ db: env.DB, messenger, to: adminEmails(env), origin }).then((r) => (r.sent || r.failed) && console.log('signup notices', JSON.stringify(r))));
      finish();
      return;
    }
    defer(failNeverDialed(env).then((n) => n && console.log('failed never-dialed calls', n)));
    defer(settleLost(env).then((n) => n && console.log('settled lost calls', n)));
    const n = numbers(env);
    defer(metaConversions(env).flush().then((count) => count && console.log('meta conversions retried', count)));
    defer(redditConversions(env).flush().then((count) => count && console.log('reddit conversions retried', count)));
    defer(n.renewDue().then((r) => console.log('number renewals', JSON.stringify(r))));
    defer(n.releaseIdle().then((r) => (r.released || r.failed) && console.log('idle free numbers released', JSON.stringify(r))));
    defer(n.settlePending().then((r) => (r.activated || r.failed || r.waiting) && console.log('pending numbers', JSON.stringify(r))));
    defer(n.refreshOffers().then((r) => console.log('number offers', JSON.stringify(r))));
    const origin = `https://${env.CANONICAL_HOST}`;
    const messenger = makeMessenger(env);
    if (env.INDEXNOW_KEY) {
      defer(submitIndexNow({ db: env.DB, site: origin, key: env.INDEXNOW_KEY, entries: sitemapEntries(origin, posts()) }).then((r) => console.log('indexnow', JSON.stringify(r))));
    }
    if (env.TEXT_CAMPAIGN_ID) {
      defer(reconcileTextNumbers(env).then((r) => (r.checked || r.enabled || r.failed) && console.log('text provisioning', JSON.stringify(r)))
        .catch((err) => console.error('text provisioning failed', errorText(err))));
    }
    if (env.FIRST_ORION_API_KEY && env.FIRST_ORION_SECRET_KEY && env.FIRST_ORION_BUSINESS_ID) {
      defer(
        syncFirstOrionNumbers({
          db: env.DB,
          apiKey: env.FIRST_ORION_API_KEY,
          secretKey: env.FIRST_ORION_SECRET_KEY,
          businessId: env.FIRST_ORION_BUSINESS_ID,
          extraNumbers: env.FIRST_ORION_EXTRA_NUMBERS,
        })
          .then((r) => (r.added || r.removed || r.rejected) && console.log('first orion numbers', JSON.stringify(r)))
          .catch((err) => console.error('first orion sync failed', errorText(err))),
      );
    }
    const start = Number(env.DRIP_START);
    if (!env.DRIP_START || !Number.isFinite(start)) {
      finish();
      return;
    }
    defer(runDrip({ db: env.DB, messenger, origin, secret: env.BETTER_AUTH_SECRET, start }).then((r) => console.log('drip', JSON.stringify(r))));
    finish();
  },
} satisfies ExportedHandler<Env>;
