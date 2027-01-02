import { hasCredentials } from './session-credentials';
import { betterAuth, type BetterAuthOptions } from 'better-auth';
import type { Hono } from 'hono';
import { createLocalJWKSet, errors, jwtVerify, type JWTPayload } from 'jose';
import { newId, now } from './ids';
import { authOptions, DIRECTORY_SERVERS, mcpResource, mcpResourceAt as resourceAt, realEmail, siteResource, type McpPath } from './auth-options';
import { origin, type AppContext, type AppEnv } from './context';
import { messengerFor } from './messaging';
import { ACCOUNT_COLUMNS, ACCOUNT_FIELDS, accounts, type Account } from '../services/accounts';
import { cutoverMode, databaseForAuth } from './db';

/**
 * The email-sign-in email: a code to type on the page that asked for it, and a link that signs in
 * whichever browser opens it. The code leads the subject, so a phone's notification shows it.
 */
export function signInEmail(url: string, code: string): { subject: string; text: string } {
  return {
    subject: `call4me sign-in code: ${code}`,
    text: `your call4me sign-in code is ${code}\n\ntype it on the page where you asked to sign in. or open this link on that same device:\n\n${url}\n\nthey work once, for an hour. asked more than once? use the newest email. if you didn't ask to sign in, ignore this email.\n`,
  };
}

type Auth = ReturnType<typeof betterAuth<ReturnType<typeof authOptions>>>;

/**
 * A better-auth instance per request. Module-scope construction is unreliable on
 * Workers (bindings are per-request and a cached instance can wedge if the first
 * request aborts), and construction is cheap.
 */
function buildAuth(env: Env, baseURL: string): Auth {
  const auth: Auth = betterAuth(
    authOptions({
      database: databaseForAuth(env) as BetterAuthOptions['database'],
      secret: env.BETTER_AUTH_SECRET,
      baseURL,
      appName: env.APP_NAME,
      google: { clientId: env.GOOGLE_CLIENT_ID ?? '', clientSecret: env.GOOGLE_CLIENT_SECRET ?? '' },
      twitter: { clientId: env.X_CLIENT_ID ?? '', clientSecret: env.X_CLIENT_SECRET ?? '' },
      // The code is made as the link is mailed, after the link's own rate limit let it through: a new
      // code replaces the one before it, so a refused request must not make one.
      sendSignInLink: async (email, url) => {
        const code = await auth.api.createVerificationOTP({ body: { email, type: 'sign-in' } });
        const { subject, text } = signInEmail(url, code);
        await messengerFor(env).sendEmail(email, subject, text);
      },
      accountExists: async (email) => (await accounts(env.DB).byEmail(email)) !== null,
    }),
  );
  return auth;
}

/**
 * One auth instance per database and origin, kept for the isolate's life. Building one runs the
 * plugins' init, and the OAuth provider's seeds its resources with a D1 query each: per request,
 * that put several round trips to the primary in front of every page.
 */
const instances = new WeakMap<D1Database, Map<string, ReturnType<typeof buildAuth>>>();

const pgInstances = new Map<string, ReturnType<typeof buildAuth>>();

export function createAuth(c: AppContext) {
  const baseURL = origin(c);
  const hyperdrive = (c.env as Env & { HYPERDRIVE?: { connectionString?: string } }).HYPERDRIVE?.connectionString;
  const mode = cutoverMode(c.env as Env & { HYPERDRIVE?: { connectionString?: string } });
  const pgKey = mode ? `cutover:${mode}|${baseURL}` : hyperdrive ? `${hyperdrive}|${baseURL}` : null;
  if (pgKey) {
    const shared = pgInstances.get(pgKey);
    if (shared) return shared;
  } else {
    let byOrigin = instances.get(c.env.DB);
    if (!byOrigin) instances.set(c.env.DB, (byOrigin = new Map()));
    const shared = byOrigin.get(baseURL);
    if (shared) return shared;
  }
  // Shared only once its init has finished. A pending init belongs to the request that started
  // it, and on Workers a canceled request's D1 calls never settle: shared while pending, it hung
  // every later auth request in the isolate (token, discovery, /account) until the client gave up.
  // Until one finishes, each request builds its own, as before the cache. A failed init is never kept.
  const built = buildAuth(c.env, baseURL);
  built.$context.then(
    () => {
      if (pgKey) pgInstances.set(pgKey, built);
      else {
        const byOrigin = instances.get(c.env.DB)!;
        if (!byOrigin.has(baseURL)) byOrigin.set(baseURL, built);
      }
    },
    () => {},
  );
  return built;
}

export function mountAuth(app: Hono<AppEnv>) {
  app.on(['GET', 'POST'], '/api/auth/*', (c) => createAuth(c).handler(c.req.raw));
  // The provider serves RFC 9728 / RFC 8414 / OIDC discovery under /api/auth; clients look at the site root.
  app.on(
    ['GET', 'HEAD'],
    ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/*', '/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/*', '/.well-known/openid-configuration', '/.well-known/openid-configuration/*'],
    (c) => createAuth(c).handler(c.req.raw),
  );
}

/** Copy Set-Cookie headers from a better-auth API call onto an outgoing response. */
export function withAuthCookies(res: Response, headers: Headers): Response {
  for (const cookie of headers.getSetCookie()) res.headers.append('set-cookie', cookie);
  return res;
}

/**
 * The call4me account that belongs to a signed-in user. First sign-in adopts an account
 * made under the same (real) email before sign-in existed, or opens a new one.
 */
export async function accountForUser(db: D1Database, user: { id: string; email: string | null; name: string | null }): Promise<Account> {
  const owned = await db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE user_id = ?`).bind(user.id).first<Account>();
  if (owned) return owned;
  const email = realEmail(user.email)?.toLowerCase() ?? null;
  if (email) await db.prepare(`UPDATE accounts SET user_id = ? WHERE email = ? AND user_id IS NULL`).bind(user.id, email).run();
  // X users may share no email; their account is keyed by the placeholder better-auth assigns.
  await db
    .prepare(`INSERT OR IGNORE INTO accounts (id, email, display_name, user_id, created_at, incoming_call_emails_since) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(newId(), email ?? (user.email ?? `${user.id}@users.invalid`).toLowerCase(), user.name || null, user.id, now(), email ? now() : null)
    .run();
  return (await db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE user_id = ?`).bind(user.id).first<Account>())!;
}

/** The signed-in person's account (cookie session), or null. */
export async function sessionAccount(c: AppContext): Promise<Account | null> {
  if (!hasCredentials(c.req.raw.headers)) return null;
  const s = await createAuth(c).api.getSession({ headers: c.req.raw.headers });
  return s ? accountForUser(c.env.DB, { id: s.user.id, email: s.user.email, name: s.user.name }) : null;
}

// ---- MCP access tokens

export function bearerToken(c: AppContext): string {
  const header = c.req.header('authorization') ?? '';
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
}

export const looksLikeJwt = (token: string) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token);

/**
 * A credential that couldn't be checked, as opposed to one that failed the check: the database it
 * is checked against didn't answer. Answered 503 with Retry-After (unavailable), never the 401 that
 * tells an MCP client its sign-in is gone: in a D1 overload on Dec 21, OAuth tokens were answered
 * "access token not accepted" for half a minute, and a 401 there asks Claude and ChatGPT users to
 * connect call4me again.
 */
export class AuthUnavailable extends Error {}

/**
 * `check`, with any failure other than jose's refusal of the token itself (expired, wrong audience,
 * bad signature, malformed) thrown as AuthUnavailable.
 */
export async function checking<T>(check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (err) {
    if (err instanceof errors.JOSEError || err instanceof AuthUnavailable) throw err;
    throw new AuthUnavailable(String(err));
  }
}

const UNAVAILABLE = 'call4me could not check this credential just now (its database is briefly overloaded). Nothing is wrong with the sign-in: try again in a few seconds.';

/** The 503 for AuthUnavailable: a JSON-RPC error for an MCP request, `{ error }` for the REST API. */
export function unavailable(rpc: boolean): Response {
  const body = rpc ? { jsonrpc: '2.0', error: { code: -32000, message: UNAVAILABLE }, id: null } : { error: UNAVAILABLE };
  return new Response(JSON.stringify(body), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '5', 'cache-control': 'no-store' } });
}

type Jwks = Awaited<ReturnType<Auth['api']['getJwks']>>;
const JWKS_TTL_MS = 5 * 60_000;
const jwksCache = new Map<string, { at: number; keys: Jwks }>();

async function jwksFor(c: AppContext): Promise<Jwks> {
  const key = origin(c);
  const hit = jwksCache.get(key);
  if (hit && Date.now() - hit.at < JWKS_TTL_MS) return hit.keys;
  const keys = await createAuth(c).api.getJwks();
  jwksCache.set(key, { at: Date.now(), keys });
  return keys;
}

/**
 * Verify an access token from our own provider for one of the given resources. Verified locally
 * against the keys in our database: the plugin's helper would fetch our JWKS over HTTP, and a
 * Worker cannot fetch itself. The public keys change only on rotation, so cache the set per
 * origin and refetch once if a token names a new kid.
 */
export async function verifyAccessToken(c: AppContext, token: string, audience: string | string[]): Promise<JWTPayload> {
  const issuer = `${origin(c)}/api/auth`;
  const verify = (keys: Jwks) => jwtVerify(token, createLocalJWKSet(keys), { issuer, audience, typ: 'at+jwt' });
  try {
    return (await verify(await jwksFor(c))).payload;
  } catch (err) {
    if ((err as { code?: string }).code !== 'ERR_JWKS_NO_MATCHING_KEY') throw err;
    jwksCache.delete(origin(c));
    return (await verify(await jwksFor(c))).payload;
  }
}

/** An MCP endpoint's resource identifier, by the path it is served at. */
export const mcpResourceAt = (c: AppContext, path: McpPath): string => resourceAt(path, origin(c));
export type { McpPath };

export const verifyMcpToken = (c: AppContext, token: string, path: McpPath = '/mcp') => verifyAccessToken(c, token, mcpResourceAt(c, path));

/** Audiences the site's own endpoints honour: the site resource and the MCP servers' (one token serves both). */
export const siteAudiences = (c: AppContext) => [siteResource(origin(c)), mcpResource(origin(c)), ...DIRECTORY_SERVERS.map((s) => resourceAt(s.path, origin(c)))];

/** Keep the verified client identity for MCP permissions. Only account keys have null claims. */
export type BearerIdentity = { account: Account; claims: JWTPayload | null };

export async function tokenIdentity(c: AppContext, claims: JWTPayload): Promise<BearerIdentity | null> {
  if (typeof claims.sub !== 'string') return null;
  const row = await c.env.DB
    .prepare(
      `SELECT u.id AS auth_user_id, u.email AS auth_email, u.name AS auth_name, ${ACCOUNT_FIELDS.map((field) => `a.${field}`).join(', ')}
       FROM "user" u LEFT JOIN accounts a ON a.user_id = u.id WHERE u.id = ?`,
    )
    .bind(claims.sub)
    .first<Account & { auth_user_id: string; auth_email: string | null; auth_name: string | null }>();
  if (!row) return null;
  if (!row.id) {
    return { account: await accountForUser(c.env.DB, { id: row.auth_user_id, email: row.auth_email, name: row.auth_name }), claims };
  }
  const account = { ...row } as Account & Record<string, unknown>;
  delete account.auth_user_id;
  delete account.auth_email;
  delete account.auth_name;
  return { account: account as Account, claims };
}

/**
 * The account behind a request's Bearer credential for the site's own endpoints (GET /api):
 * an OAuth access token for the site or MCP resource, or a call4me API key. Null when there
 * is none or it does not verify; AuthUnavailable when it couldn't be checked (app.onError).
 */
export async function bearerAccount(c: AppContext): Promise<Account | null> {
  const account = (await bearerIdentity(c))?.account ?? null;
  // Named on the request's log line (lib/api-log.ts).
  if (account) c.set('apiAccount', account.id);
  return account;
}

export async function bearerIdentity(c: AppContext): Promise<BearerIdentity | null> {
  const token = bearerToken(c);
  if (!token) return null;
  if (!looksLikeJwt(token)) {
    const account = await checking(() => accounts(c.env.DB).byKey(token, c.env.BETTER_AUTH_SECRET));
    return account ? { account, claims: null } : null;
  }
  try {
    return await checking(async () => tokenIdentity(c, await verifyAccessToken(c, token, siteAudiences(c))));
  } catch (err) {
    if (err instanceof AuthUnavailable) throw err;
    console.warn('site token rejected', String(err));
    return null;
  }
}

/**
 * The RFC 9728 challenge: 401 + WWW-Authenticate so MCP clients start (or repeat) the OAuth flow,
 * for the MCP server at `path`, or '/' for the site's own resource (the REST API's).
 */
export function challenge(c: AppContext, message: string, error?: string, path: McpPath | '/' = '/mcp'): Response {
  const metadata = `${origin(c)}/.well-known/oauth-protected-resource${path === '/' ? '' : path}`;
  // A header value is a quoted ASCII string: no double quotes, nothing past Latin-1 (Workers throws).
  const description = message.replace(/"/g, "'").replace(/…/g, '...').replace(/[^\x20-\x7e]/g, '?');
  const params = [`resource_metadata="${metadata}"`, ...(error ? [`error="${error}"`, `error_description="${description}"`] : [])];
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }), {
    status: 401,
    headers: { 'content-type': 'application/json', 'www-authenticate': `Bearer ${params.join(', ')}` },
  });
}

/** ADMIN_EMAILS as a list: Nick's addresses, which also get an email for every signup. */
export const adminEmails = (env: Pick<Env, 'ADMIN_EMAILS'>): string[] =>
  (env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

/**
 * Nick's accounts (ADMIN_EMAILS): they run the blog at /admin/blog and read paid posts. Checked
 * against the signed-in user's verified email, not the account's: an account's email can be
 * set from what a buyer typed into Checkout (services/topups.ts), which nobody verified.
 */
export async function isAdmin(env: Pick<Env, 'ADMIN_EMAILS' | 'DB'>, account: Account | null): Promise<boolean> {
  const admins = adminEmails(env);
  if (!account || admins.length === 0) return false;
  const u = await env.DB.prepare(`SELECT u.email FROM accounts a JOIN "user" u ON u.id = a.user_id WHERE a.id = ? AND u.emailVerified = TRUE`).bind(account.id).first<{ email: string }>();
  const email = realEmail(u?.email)?.toLowerCase();
  return Boolean(email && admins.includes(email));
}
