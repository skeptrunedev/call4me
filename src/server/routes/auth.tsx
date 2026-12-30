import { Hono } from 'hono';
import { createAuth, withAuthCookies } from '../lib/auth';
import { codeAttempt, signInOnce } from '../lib/code-sign-in';
import { field, origin, safeNext, sameOrigin, type AppContext, type AppEnv } from '../lib/context';
import { signInPrompt } from '../lib/prompts';
import { THROWAWAY_EMAIL_MESSAGE } from '../lib/throwaway-email';
import { ConsentPage, EmailLinkPage, LoginPage } from '../views/account';

/** Sign-in with Google or X (better-auth), password sign-in for provisioned accounts, and the consent step of the MCP OAuth provider. */
export const authRoutes = new Hono<AppEnv>();

const providers = (c: AppContext) => ({ google: Boolean(c.env.GOOGLE_CLIENT_ID), x: Boolean(c.env.X_CLIENT_ID) });

/** What the email-link verify endpoint reports (as `?error=CODE`) when a link is spent or stale. */
const LINK_ERROR = /^[A-Z_]+$/;

/**
 * The OAuth provider sends prompt=login to /login with a signed authorize query. This login page
 * satisfies that prompt, so continue to authorize without it; otherwise authorize sees prompt=login
 * again and sends the signed-in browser back here forever. Authorize accepts the plain query, so
 * drop the signed-query fields too.
 */
function afterLogin(next: string): string {
  if (!next.startsWith('/api/auth/oauth2/authorize?')) return next;
  const url = new URL(next, 'https://call4me.invalid');
  const prompts = url.searchParams
    .getAll('prompt')
    .flatMap((v) => v.split(' '))
    .filter((p) => p && p !== 'login');
  if (prompts.length) url.searchParams.set('prompt', prompts.join(' '));
  else url.searchParams.delete('prompt');
  for (const key of ['sig', 'exp', 'ba_iat', 'ba_param']) url.searchParams.delete(key);
  return `${url.pathname}${url.search}`;
}

authRoutes.get('/login', (c) => {
  const url = new URL(c.req.url);
  // The OAuth provider (MCP sign-in) sends people here with its signed authorize query; after
  // sign-in they continue at the authorize endpoint, which then asks for consent.
  const fromOAuth = url.searchParams.has('client_id') && url.searchParams.has('sig');
  const next = fromOAuth ? afterLogin(`/api/auth/oauth2/authorize?${url.search.slice(1)}`) : afterLogin(safeNext(c.req.query('next')));
  if (c.get('account')) return c.redirect(next, 303);
  const error = c.req.query('error');
  // People signing in for an agent's OAuth flow are already mid-connect; everyone else can have their agent do it.
  return c.html(
    <LoginPage
      next={next}
      email={c.req.query('email')}
      error={error && LINK_ERROR.test(error) ? 'that sign-in link expired or was already used. get a new one below.' : error}
      providers={providers(c)}
      agentPrompt={fromOAuth ? undefined : signInPrompt(origin(c))}
    />,
  );
});

for (const [path, provider, label] of [
  ['google', 'google', 'google'],
  ['x', 'twitter', 'x'],
] as const) {
  authRoutes.post(`/login/${path}`, async (c) => {
    const next = afterLogin(safeNext(field(await c.req.formData(), 'next')));
    const { headers, response } = await createAuth(c).api.signInSocial({
      body: { provider, callbackURL: next, errorCallbackURL: `/login?error=${label}+sign-in+failed` },
      headers: c.req.raw.headers,
      returnHeaders: true,
    });
    if (!response.url) return c.html(<LoginPage next={next} error={`${label} sign-in is not available right now`} providers={providers(c)} />, 502);
    return withAuthCookies(c.redirect(response.url, 303), headers);
  });
}

/**
 * Sign-in by email (a link and a code in one email), which also opens an account for a new email.
 * Through the HTTP handler rather than auth.api so better-auth's per-address rate limit guards the mailbox.
 */
authRoutes.post('/login/email', async (c) => {
  const form = await c.req.formData();
  const next = afterLogin(safeNext(field(form, 'next')));
  const email = field(form, 'email', 200);
  const res = await createAuth(c).handler(
    new Request(`${origin(c)}/api/auth/sign-in/magic-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: origin(c), 'cf-connecting-ip': c.req.header('cf-connecting-ip') ?? '' },
      body: JSON.stringify({ email, callbackURL: next, errorCallbackURL: `/login?next=${encodeURIComponent(next)}` }),
    }),
  );
  if (res.ok) return c.html(<LoginPage next={next} email={email} sent providers={providers(c)} />);
  const body = await res.text().catch(() => '');
  const throwaway = res.status === 400 && errorCode(body) === 'THROWAWAY_EMAIL';
  const error = res.status === 429 ? 'too many sign-in emails asked for. wait a minute and try again.' : throwaway ? THROWAWAY_EMAIL_MESSAGE : res.status === 400 ? 'that email address does not look right.' : 'could not send the sign-in email. try again.';
  if (res.status >= 500) console.error('sign-in link failed', res.status, body);
  return c.html(<LoginPage next={next} email={email} error={error} providers={providers(c)} />, res.status === 429 ? 429 : 400);
});

/** The code a better-auth error body carries (THROWAWAY_EMAIL, INVALID_OTP...), if it is one. */
function errorCode(body: string): string | undefined {
  try {
    return (JSON.parse(body) as { code?: string }).code;
  } catch {
    return undefined;
  }
}

/** What the code sign-in endpoint's error codes mean to the person typing the code. */
const CODE_ERRORS: Record<string, string> = {
  INVALID_OTP: "that code isn't right. check it against the newest sign-in email.",
  OTP_EXPIRED: 'that code expired. get a new one below.',
  TOO_MANY_ATTEMPTS: 'too many wrong codes. get a new one below.',
};

/**
 * Sign-in by the code in that email, typed into the browser that asked for it. The link signs in
 * whichever browser opens it: connecting Claude on a computer, vdshustov opened the email on an
 * iPhone three times, and each time the phone signed in and approved while Claude, waiting on the
 * computer, never heard back (Nov 18). Through the HTTP handler for its per-address rate limit.
 * Once per attempt (lib/code-sign-in.ts): the same browser sending the code twice is signed in both times.
 */
authRoutes.post('/login/code', async (c) => {
  // Another site's form could sign this browser into an account of its choosing.
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const form = await c.req.formData();
  const next = afterLogin(safeNext(field(form, 'next')));
  const email = field(form, 'email', 200);
  const otp = field(form, 'code', 20).replace(/\D/g, '');
  const address = c.req.header('cf-connecting-ip') ?? '';
  const attempt = await codeAttempt(email, otp, address, c.req.header('user-agent') ?? '');
  const res = await signInOnce(c.env.DB, attempt, () =>
    createAuth(c).handler(
      new Request(`${origin(c)}/api/auth/sign-in/email-otp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: origin(c), 'cf-connecting-ip': address },
        body: JSON.stringify({ email, otp }),
      }),
    ),
  );
  if (res.ok) return withAuthCookies(c.redirect(next, 303), res.headers);
  const body = (await res.json().catch(() => ({}))) as { code?: string };
  const error = res.status === 429 ? 'too many tries. wait a minute and try again.' : (body.code && CODE_ERRORS[body.code]) || 'could not sign in with that code. try again.';
  if (res.status >= 500) console.error('sign-in code failed', res.status, body.code);
  return c.html(<LoginPage next={next} email={email} sent error={error} providers={providers(c)} />, res.status === 429 ? 429 : 400);
});

/** Where the emailed link lands. Verifying spends the link, so it waits for a click: mail scanners open every link. */
authRoutes.get('/login/email', (c) => {
  const url = new URL(c.req.url);
  if (!url.searchParams.get('token')) return c.redirect('/login', 302);
  // Signing in for an agent's OAuth flow: the app waits in the browser that started it.
  const connecting = (url.searchParams.get('callbackURL') ?? '').startsWith('/api/auth/oauth2/authorize');
  return c.html(<EmailLinkPage params={[...url.searchParams]} connecting={connecting} />);
});

/** Accounts made with scripts/create-password-user.mjs; there is no password sign-up. */
authRoutes.post('/login/password', async (c) => {
  const form = await c.req.formData();
  const next = afterLogin(safeNext(field(form, 'next')));
  try {
    const { headers } = await createAuth(c).api.signInEmail({
      body: { email: field(form, 'email', 200), password: field(form, 'password', 200) },
      headers: c.req.raw.headers,
      returnHeaders: true,
    });
    return withAuthCookies(c.redirect(next, 303), headers);
  } catch {
    return c.html(<LoginPage next={next} error="wrong email or password" providers={providers(c)} />, 401);
  }
});

authRoutes.post('/logout', async (c) => {
  const { headers } = await createAuth(c).api.signOut({ headers: c.req.raw.headers, returnHeaders: true });
  return withAuthCookies(c.redirect('/', 303), headers);
});

// ---- OAuth consent (the provider redirects here with a signed query; we answer through its consent endpoint)

async function clientName(c: AppContext, clientId: string): Promise<string> {
  // Better Auth's Postgres tables use quoted camelCase names; unquoted identifiers fold to lowercase.
  const row = await c.env.DB.prepare(`SELECT name FROM "oauthClient" WHERE "clientId" = ?`).bind(clientId).first<{ name: string | null }>();
  return row?.name || 'an MCP client';
}

authRoutes.get('/oauth/consent', async (c) => {
  const url = new URL(c.req.url);
  if (!c.get('account')) return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, 303);
  return c.html(<ConsentPage client={await clientName(c, url.searchParams.get('client_id') ?? '')} query={url.search.slice(1)} />);
});

authRoutes.post('/oauth/consent', async (c) => {
  if (!c.get('account')) return c.redirect('/login', 303);
  const form = await c.req.formData();
  const query = field(form, 'oauth_query', 8000);
  const accept = field(form, 'decision', 10) === 'allow';
  // Through the HTTP handler rather than auth.api: the consent endpoint reads request-scoped
  // state that only the handler path sets up.
  const res = await createAuth(c).handler(
    new Request(`${origin(c)}/api/auth/oauth2/consent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: c.req.header('cookie') ?? '', origin: origin(c) },
      body: JSON.stringify({ accept, oauth_query: query }),
    }),
  );
  const body = (await res.json().catch(() => ({}))) as { url?: string; error?: string; error_description?: string; message?: string };
  if (res.ok && body.url) return c.redirect(body.url, 303);
  const message = [body.error, body.error_description ?? body.message].filter(Boolean).join(' ') || `status ${res.status}`;
  const params = new URLSearchParams(query);
  return c.html(<ConsentPage client={await clientName(c, params.get('client_id') ?? '')} query={query} error={`could not complete: ${message}. start again from your MCP client.`} />, 400);
});
