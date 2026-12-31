import type { Child, FC } from 'hono/jsx';
import { raw } from 'hono/html';
import { tryGetContext } from 'hono/context-storage';
import type { AppEnv } from '../lib/context';
import { GA_MEASUREMENT_ID } from '../lib/ga';
import type { RedditPixelEvent } from '../lib/reddit';
import { PAGES, SITE, SITE_TITLE, type PageKey, type PageOverride } from '../lib/pages';
import { OG_CARD_VERSION } from '../lib/og-card';
import { pageGraph } from '../lib/entity';
import { usageParts } from '../services/stats';
import { usage } from '../lib/usage-cache';
import { useStaticRender } from '../lib/static-render';
import { errorText } from '../lib/errors';

export { SITE_DESCRIPTION } from '../lib/pages';

/**
 * The footer's usage figures, read through the edge cache (lib/usage-cache.ts). The wrapper is
 * display: contents, so each figure sits in the footer's own spacing like its other items (the
 * space between them only shows where the footer isn't a flex row).
 */
export const CallCount: FC = () => {
  const staticConfig = useStaticRender();
  if (staticConfig) return <span class="footer-usage" data-site-call-count aria-live="polite">loading call count</span>;
  const ctx = tryGetContext<AppEnv>();
  // Standalone rendering (for previews and tests) has no database binding.
  return ctx ? renderCallCount(ctx.env.DB, ctx.req.url, ctx.executionCtx) : null;
};

async function renderCallCount(db: D1Database, url: string, waiter: Pick<ExecutionContext, 'waitUntil'>) {
  try {
    const [calls, minutes] = usageParts(await usage(db.withSession('first-unconstrained'), url, waiter));
    return <span class="footer-usage"><span>{calls}</span> <span>{minutes}</span></span>;
  } catch (error) {
    console.error('footer call count failed', errorText(error));
    return <span class="footer-usage">call count unavailable</span>;
  }
}

/**
 * Client-side engagement and CTA events to GA and a first-party mirror (/track, routes/public.tsx),
 * so link clicks, form starts, prompt copies, recording plays and blog read depth are not lost to
 * ad blockers and can be read next to server events.
 */
const TRACK_SCRIPT = `
(function () {
  var page = location.pathname;
  function beacon(name, props) {
    try { if (navigator.sendBeacon) navigator.sendBeacon('/track', new Blob([JSON.stringify({ name: name, props: props || {} })], { type: 'application/json' })); } catch (e) {}
  }
  function send(name, props) {
    props = props || {};
    props.page = props.page || page;
    if (typeof window.gtag === 'function') window.gtag('event', name, props);
    beacon(name, props);
  }
  beacon('page_view', { path: page, referrer: document.referrer ? String(document.referrer).slice(0, 200) : '' });
  document.addEventListener('click', function (ev) {
    var t = ev.target;
    var copy = t && t.closest ? t.closest('.copy-prompt') : null;
    if (copy) send('prompt_copied', { label: (copy.textContent || '').trim().slice(0, 60) });
    var a = t && t.closest ? t.closest('a[href]') : null;
    if (!a) return;
    var raw = a.getAttribute('href') || '';
    if (!raw || raw.charAt(0) === '#' || /^(javascript|mailto|tel):/i.test(raw)) return;
    var u; try { u = new URL(a.href, location.href); } catch (e) { return; }
    var internal = u.origin === location.origin;
    if (internal && u.pathname === page && u.hash) return;
    send('link_click', { target: internal ? u.pathname : u.hostname, outbound: !internal });
  }, true);
  document.addEventListener('submit', function (ev) {
    var f = ev.target;
    if (!f || f.tagName !== 'FORM') return;
    var action = new URL(f.getAttribute('action') || location.href, location.href).pathname;
    send('form_submit', { action: action });
    if (action === '/add-funds' || action === '/buy' || action === '/account/funds' || action.indexOf('/add/') === 0) send('begin_checkout', { action: action });
  }, true);
  document.addEventListener('play', function (ev) {
    var el = ev.target;
    if (el && el.tagName === 'AUDIO') send('audio_play', { src: String(el.getAttribute('src') || '').split('/').pop() });
  }, true);
  if (document.body && String(document.body.dataset.page || '').indexOf('blog') === 0) {
    var seen = {};
    window.addEventListener('scroll', function () {
      var room = document.documentElement.scrollHeight - window.innerHeight;
      if (room <= 0) return;
      var pct = Math.round((window.scrollY / room) * 100);
      [50, 100].forEach(function (depth) {
        if (pct >= depth && !seen[depth]) { seen[depth] = 1; send('blog_scroll', { depth: depth }); }
      });
    }, { passive: true });
  }
})();
`;

/** Copies the textarea that follows a `.copy-prompt` button: execCommand first (works on any real click), clipboard API second. */
const COPY_SCRIPT = `
(function () {
  var buttons = document.querySelectorAll('.copy-prompt');
  for (var i = 0; i < buttons.length; i++) bind(buttons[i]);
  function bind(b) {
    var t = document.getElementById(b.getAttribute('data-target'));
    if (!t) return;
    var idle = b.textContent;
    function done(ok) {
      b.textContent = ok ? '[ copied. paste it into your agent ]' : '[ could not copy: select the text below ]';
      if (!ok) { t.hidden = false; t.focus(); t.select(); }
      var article = b.closest('[data-article-call]');
      if (ok && article && typeof window.gtag === 'function') window.gtag('event', 'article_call_brief_copied', { article_slug: article.getAttribute('data-article-call') });
      setTimeout(function () { b.textContent = idle; }, 3000);
    }
    b.addEventListener('click', function () {
      var ok = false, wasHidden = t.hidden;
      try { t.hidden = false; t.select(); ok = document.execCommand('copy'); t.hidden = wasHidden; window.getSelection().removeAllRanges(); } catch (e) { ok = false; t.hidden = wasHidden; }
      if (ok) return done(true);
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t.value).then(function () { done(true); }, function () { done(false); });
      else done(false);
    });
  }
})();
`;

/**
 * Google Analytics 4 (lib/ga.ts). Signed in, visits carry the account id as user_id and the hashed
 * email as user-provided data, set ahead of config so every hit has it; the email itself never.
 */
const gaScript = (userId: string | null, emailHash: string | null) => `
window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('js', new Date());${emailHash ? `\ngtag('set', 'user_data', ${scriptValue({ sha256_email_address: emailHash })});` : ''}
gtag('config', '${GA_MEASUREMENT_ID}'${userId ? `, ${scriptValue({ user_id: userId })}` : ''});
`;

/** A value written into an inline script, unable to close the script tag. */
const scriptValue = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');

/**
 * Meta Pixel (lib/meta.ts), Meta's base code. Signed in, advanced matching passes the account id as
 * external_id, which the Pixel hashes before sending; nothing else about the person.
 */
const metaPixelScript = (pixelId: string, externalId: string | null) => `
!function(f,b,e,v,n,t,s)
{if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window, document,'script',
'https://connect.facebook.net/en_US/fbevents.js');
fbq('init', ${scriptValue(pixelId)}${externalId ? `, ${scriptValue({ external_id: externalId })}` : ''});
fbq('track', 'PageView');
`;

/** Reddit's base Pixel plus optional conversion events whose ids match CAPI for deduplication. */
const redditPixelScript = (pixelId: string, externalId: string | null, events: RedditPixelEvent[]) => `
!function(w,d){if(!w.rdt){var p=w.rdt=function(){p.sendEvent?p.sendEvent.apply(p,arguments):p.callQueue.push(arguments)};p.callQueue=[];var t=d.createElement('script');t.src='https://www.redditstatic.com/ads/pixel.js';t.async=!0;var s=d.getElementsByTagName('script')[0];s.parentNode.insertBefore(t,s)}}(window,document);
rdt('init', ${scriptValue(pixelId)}${externalId ? `, ${scriptValue({ externalId })}` : ''});
rdt('track', 'PageVisit');
${events
  .map((event) => {
    const data = {
      conversionId: event.conversionId,
      ...(event.customEventName ? { customEventName: event.customEventName } : {}),
      ...(event.currency ? { currency: event.currency } : {}),
      ...(event.value !== undefined ? { value: event.value } : {}),
      ...(event.itemCount !== undefined ? { itemCount: event.itemCount } : {}),
    };
    return `rdt('track', ${scriptValue(event.name)}, ${scriptValue(data)});`;
  })
  .join('\n')}
`;

/**
 * WebMCP (webmachinelearning.github.io/webmcp): the site's key actions as in-page tools for
 * browser agents. Placing calls needs the MCP server (signed in); these read the site, hand
 * over the install prompt, and open pages or the add-funds checkout for the person at the keyboard.
 */
const WEBMCP_SCRIPT = `
(function () {
  var mc = (document.modelContext || navigator.modelContext); if (!mc || typeof mc.registerTool !== 'function') return;
  var PAGES = { home: '/', examples: '/examples', mcp: '/mcp', blog: '/blog', rules: '/rules', privacy: '/privacy', terms: '/terms', account: '/account' };
  var pageArg = { type: 'object', properties: { page: { type: 'string', enum: Object.keys(PAGES), description: 'home, examples (real calls), mcp (install), blog, rules, privacy, terms, or account (signed in)' } }, required: ['page'] };
  var tools = [
    { name: 'call4me_read_page', description: 'Read a call4me page as markdown: home (what call4me does and pricing), examples (real call excerpts and transcripts), mcp (how to install), blog (posts), rules, privacy, terms, or account (balance and calls; needs the person signed in).',
      inputSchema: pageArg,
      execute: function (a) { return fetch(PAGES[a.page] || '/', { headers: { accept: 'text/markdown' } }).then(function (r) { return r.text(); }); } },
    { name: 'call4me_get_install_prompt', description: 'The prompt that installs the call4me MCP server in Claude Code, Codex, Claude Desktop, claude.ai, ChatGPT, Muse, or Grok Bot and signs the person in (signing in with Google or X the first time is the sign-up); the agent then gets tools to place phone calls.',
      inputSchema: { type: 'object', properties: {} },
      execute: function () { return fetch('/mcp').then(function (r) { return r.text(); }).then(function (h) { var t = new DOMParser().parseFromString(h, 'text/html').getElementById('install-prompt'); return { prompt: t ? t.textContent : '' }; }); } },
    { name: 'call4me_open_page', description: 'Navigate this tab to a call4me page.', inputSchema: pageArg,
      execute: function (a) { location.href = PAGES[a.page] || '/'; return { ok: true }; } },
    { name: 'call4me_add_funds', description: 'Open the Stripe checkout for call4me credits in this tab ($10 units, the person picks how many; reloads monthly until stopped in their account, with auto top-up when the balance runs low unless they turn it off on Stripe). Nothing is charged until the person pays on Stripe.',
      inputSchema: { type: 'object', properties: {} },
      execute: function () { var f = document.createElement('form'); f.method = 'post'; f.action = '/add-funds'; document.body.appendChild(f); f.submit(); return { ok: true }; } }
  ];
  for (var i = 0; i < tools.length; i++) { try { tools[i].annotations = { readOnlyHint: tools[i].name === 'call4me_read_page' || tools[i].name === 'call4me_get_install_prompt' }; var p = mc.registerTool(tools[i]); if (p && p.catch) p.catch(function () {}); } catch (e) {} }
})();
`;

export const Layout: FC<{
  title?: string;
  signedIn?: boolean;
  /** Pages carrying webhook credentials keep third party scripts out. */
  analytics?: boolean;
  /** Private pages can opt out of the inline copy helpers and WebMCP. */
  scripts?: boolean;
  /** Which page this is, for its social preview (lib/pages.ts). */
  page?: PageKey;
  /** Overrides the page's canonical path, for pages with an id in the URL. */
  path?: string;
  /** Overrides for pages whose preview depends on their content (blog posts). */
  meta?: PageOverride;
  /** Search/filter variants and other one-off pages should not compete with their canonical page. */
  noindex?: boolean;
  /** Browser events also sent by CAPI, with the same conversion ids. */
  redditEvents?: RedditPixelEvent[];
  children?: Child;
}> = ({ title, signedIn = false, analytics = true, scripts = true, page = 'message', path, meta: override, noindex = false, redditEvents = [], children }) => {
  const meta = PAGES[page];
  const fullTitle = title ? `${title} - call4me` : SITE_TITLE;
  const description = override?.description ?? meta.description;
  const url = `${SITE}${path ?? meta.path}`;
  const image = `${SITE}${override?.image ?? `/og/${meta.card}.png?v=${OG_CARD_VERSION}`}`;
  const alt = override?.imageAlt ?? `call4me: ${title ?? 'your AI agent makes phone calls for you'}`;
  const hidden = noindex || ('noindex' in meta && meta.noindex);
  // Pages kept out of search carry no structured data; every other page carries the whole graph.
  const graph = hidden ? null : pageGraph({
    url,
    name: title ?? SITE_TITLE,
    description,
    image,
    published: override?.published,
    modified: override?.modified,
    trail: (path ?? meta.path).startsWith('/blog/') ? [{ name: 'blog', url: `${SITE}${PAGES.blog.path}` }] : [],
    nodes: override?.jsonLd ?? [],
  });
  const ctx = tryGetContext<AppEnv>();
  const staticConfig = useStaticRender();
  const accountId = ctx?.get('account')?.id ?? null;
  // Native transitions need both documents to opt in. Keep private and transactional
  // renders out, including signed-in public pages that can contain an install key.
  const publicNavigation = !signedIn && !accountId && !('noindex' in meta && meta.noindex) && (!ctx || ctx.req.method === 'GET');
  const pixelId = analytics && (ctx?.env.META_PIXEL_ID ?? staticConfig?.metaPixelId);
  // Never give third-party browser code access to account pages, call transcripts/recordings,
  // admin pages, or public examples/blog posts that contain call content. CAPI covers later usage.
  const redditSafePath = ['/', '/mcp', '/login', '/rules', '/privacy', '/terms', '/support', '/voices', '/welcome'].includes(ctx ? new URL(ctx.req.url).pathname : (path ?? meta.path));
  const redditPixelId = redditSafePath ? (ctx?.env.REDDIT_PIXEL_ID ?? staticConfig?.redditPixelId) : undefined;
  const domainVerification = ctx?.env.META_DOMAIN_VERIFICATION ?? staticConfig?.metaDomainVerification;
  return (
  <>
    {raw('<!DOCTYPE html>')}
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <link rel="stylesheet" href="/static/style.css" />
        {(page === "blog" || page === "blogArchive" || page === "message") && <link rel="stylesheet" href="/static/blog.css" />}
        {page === 'home' && <link rel="stylesheet" href="/static/home.css" />}
        {page === 'superintelligenceCalling' && <link rel="stylesheet" href="/static/superintelligence-calling.css" />}
        {publicNavigation && <link rel="stylesheet" href="/static/navigation.css" />}
        <title>{fullTitle}</title>
        <meta name="description" content={description} />
        {hidden && <meta name="robots" content="noindex,follow" />}
        <meta name="theme-color" content="#ffb000" />
        {domainVerification && <meta name="facebook-domain-verification" content={domainVerification} />}
        <link rel="canonical" href={url} />
        <link rel="alternate" type="application/atom+xml" href="/blog/feed.xml" title="call4me blog" />
        <link rel="alternate" type="application/rss+xml" href="/blog/rss.xml" title="call4me blog RSS" />
        {override?.published && <meta property="article:published_time" content={override.published} />}
        {override?.modified && <meta property="article:modified_time" content={override.modified} />}
        {override?.type === 'article' && <meta property="article:author" content="https://x.com/skeptrune" />}
        {graph && <script type="application/ld+json">{raw(JSON.stringify(graph).replace(/</g, '\\u003c'))}</script>}
        <link rel="ai-catalog" href="/.well-known/ai-catalog.json" type="application/ai-catalog+json" />
        <link rel="ard" href="/.well-known/ard.json" />
        <link rel="alternate" type="text/markdown" href={path ?? meta.path} title="markdown version (Accept: text/markdown)" />
        {/* Open Graph: Slack, Discord, Signal, iMessage, Facebook, LinkedIn read these. */}
        <meta property="og:site_name" content="call4me" />
        <meta property="og:type" content={override?.type ?? 'website'} />
        <meta property="og:locale" content="en_US" />
        <meta property="og:title" content={fullTitle} />
        <meta property="og:description" content={description} />
        <meta property="og:url" content={url} />
        <meta property="og:image" content={image} />
        <meta property="og:image:secure_url" content={image} />
        <meta property="og:image:type" content="image/png" />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta property="og:image:alt" content={alt} />
        {/* X / Twitter */}
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:site" content="@skeptrune" />
        <meta name="twitter:creator" content="@skeptrune" />
        <meta name="twitter:title" content={fullTitle} />
        <meta name="twitter:description" content={description} />
        <meta name="twitter:image" content={image} />
        <meta name="twitter:image:alt" content={alt} />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        {analytics && <>
          <script src="https://analytics.ahrefs.com/analytics.js" data-key="Sy+Jmk5GRDykk/0THUQjsg" async></script>
          <script async src={`https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`}></script>
          <script>{raw(gaScript(accountId, ctx?.get('gaEmailHash') ?? null))}</script>
          {pixelId && <script>{raw(metaPixelScript(pixelId, accountId))}</script>}
          {redditPixelId && <script>{raw(redditPixelScript(redditPixelId, accountId, redditEvents))}</script>}
        </>}
      </head>
      <body class={`site-page page-${page}`} data-page={page} data-site-static={staticConfig ? "true" : undefined}>
        {pixelId && (
          <noscript>
            <img height="1" width="1" style="display:none" alt="" src={`https://www.facebook.com/tr?id=${encodeURIComponent(pixelId)}&ev=PageView&noscript=1`} />
          </noscript>
        )}
        <header class="site-header">
          <div id="masthead">
            <a class="logo" href="/" aria-label="call4me home">
              <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true"><path d="M7 3H4a1 1 0 0 0-1 1c0 9.4 7.6 17 17 17a1 1 0 0 0 1-1v-3l-5-2-2 2a15 15 0 0 1-7-7l2-2-2-5Z" /></svg>
              call4me
            </a>
            {page !== 'home' && <span class="bc">your AI agent makes phone calls for you</span>}
          </div>
          <nav id="topnav" aria-label="main navigation">
            <a href="/" aria-current={page === 'home' ? 'page' : undefined}>home</a>
            <a href="/examples" aria-current={page === 'examples' ? 'page' : undefined}>examples</a>
            <a href="/companies" aria-current={page === 'companies' ? 'page' : undefined}>customer service numbers</a>
            <a href="/mcp" aria-current={page === 'mcp' ? 'page' : undefined}>install mcp</a>
            <a href="/blog" aria-current={page === 'blog' || page === 'blogArchive' ? 'page' : undefined}>blog</a>
            {/* Stable on static pages; /account handles sign in when needed. */}
            <a class="account-link" href="/account">my account</a>
          </nav>
          {/* Sign up first, then load credits on the account page; signed-in visitors pass straight through. */}
          <form method="get" action="/login" class="navform">
            <input type="hidden" name="next" value="/account" />
            <button type="submit">get started</button>
          </form>
        </header>
        <div class="site-content" id="content">{children}</div>
        <footer>
          <div class="footer-inner">
            <a class="footer-brand" href="/">call4me</a>
            <nav class="footer-links" aria-label="footer navigation">
              <a href="/rules">rules</a>
              <a href="/privacy">privacy</a>
              <a href="/terms">terms</a>
              <a href="/support">support</a>
              <a href="/about">about</a>
              <a href="/pricing">pricing</a>
              <a href="/ai-call-assistant">ai call assistant</a>
              <a href="/app-that-calls-businesses-for-you">app that calls businesses for you</a>
              <a href="/hold-for-me">ai that waits on hold</a>
              <a href="/book-doctor-appointment">ai that books doctor appointments</a>
              <a href="/cancel-subscription">ai that cancels subscriptions</a>
              <a href="/book-restaurant-reservation">ai that books restaurants</a>
              <a href="/call-customer-service">ai that calls customer service</a>
              <a href="/negotiate-bills">ai bill negotiation</a>
              <a href="/dispute-a-charge">ai that disputes charges</a>
              <a href="/phone-anxiety">phone anxiety</a>
              <a href="/blog">blog</a>
              <a href="/companies">customer service numbers</a>
              <a href="/students">students</a>
              <a href="/voices">voices</a>
              <a href="/hold-times">customer service hold times</a>
              <a href="/superintelligence-calling-index">superintelligence calling index</a>
              <a class="rss-link" href="/blog/rss.xml" type="application/rss+xml" aria-label="Subscribe to the RSS feed" title="RSS feed">RSS</a>
            </nav>
            <div class="footer-meta">
              <span>© call4me</span><span>operated by Skeptrune LLC</span><CallCount />
              <nav class="footer-socials" aria-label="follow Nick Khami">
                <a href="https://x.com/skeptrune" aria-label="Nick Khami on X" title="Nick Khami on X">
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path d="m4 3 12 18h4L8 3H4Zm1 18L19 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" /></svg>
                </a>
                <a href="https://www.linkedin.com/in/nkhami/" aria-label="Nick Khami on LinkedIn" title="Nick Khami on LinkedIn">
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><rect x="3" y="3" width="18" height="18" rx="2" fill="none" stroke="currentColor" stroke-width="1.5" /><path d="M7 10v7m0-11v2m4 9v-7m0 3c0-4 6-4 6 0v4" fill="none" stroke="currentColor" stroke-width="1.8" /></svg>
                </a>
              </nav>
            </div>
          </div>
        </footer>
        {staticConfig && <script src="/static/site-data.js" defer></script>}
        {scripts && analytics && <script>{raw(TRACK_SCRIPT)}</script>}
        {scripts && <script>{raw(COPY_SCRIPT)}</script>}
        {scripts && <script>{raw(WEBMCP_SCRIPT)}</script>}
      </body>
    </html>
  </>
  );
};

/** A button that copies `text`, with the text itself shown underneath for people who prefer to select it. */
export const CopyBlock: FC<{ id: string; text: string; label?: string; rows?: number; hidden?: boolean }> = ({ id, text, label = '[ copy prompt for your agent ]', rows = 14, hidden = false }) => (
  <div class="copyblock">
    <button type="button" class="linkbutton copy copy-prompt" data-target={id}>
      {label}
    </button>
    <textarea id={id} readonly rows={rows} hidden={hidden} aria-label="prompt for your agent">
      {text}
    </textarea>
  </div>
);
