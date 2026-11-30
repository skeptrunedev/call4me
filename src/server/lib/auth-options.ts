import { COOKIE_PREFIX } from './session-credentials';
import type { BetterAuthOptions } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { bearer, emailOTP, jwt, magicLink } from 'better-auth/plugins';
import { mcp } from '@better-auth/mcp';
import { THROWAWAY_EMAIL_MESSAGE, throwawayEmail } from './throwaway-email';

/**
 * better-auth configuration shared by the worker (per-request instance) and the
 * schema-generation CLI config (auth.config.ts). Anything that touches env or
 * bindings comes in through `deps` so this module stays pure.
 *
 * Mirrors skillbay: Google and X sign-in for the site, and an OAuth 2.1 provider
 * for the MCP endpoint so MCP clients sign people in through the browser.
 */

export interface AuthDeps {
  database: BetterAuthOptions['database'];
  secret: string;
  baseURL: string;
  appName: string;
  google: { clientId: string; clientSecret: string };
  twitter: { clientId: string; clientSecret: string };
  /** Mails a sign-in link and, in the same email, a sign-in code (the email sign-in below). */
  sendSignInLink: (email: string, url: string) => Promise<void>;
  /** Whether a call4me account has this email, signed in or not (Checkout opens one before sign-in). */
  accountExists: (email: string) => Promise<boolean>;
}

/** Prefix of better-auth's cookies (`callbay.session_token`); kept from before the rename so sessions survive. */
export { COOKIE_PREFIX } from './session-credentials';
const ACCESS_TOKEN_TTL = 7 * 24 * 3600;
/** Where an emailed sign-in link lands: our page with a button, not the verify endpoint itself. */
export const SIGN_IN_LINK_PATH = '/login/email';
/** How long an emailed sign-in link and its code work. An hour: relay addresses and some inboxes deliver minutes late. */
const SIGN_IN_EMAIL_TTL = 3600;
/** How long a Google or X sign-in's state lasts: better-auth keeps it in the database for 10 minutes. */
export const OAUTH_STATE_TTL_S = 600;

/**
 * The email-otp plugin's HTTP endpoints other than signing in with a code. Codes go out only in
 * the sign-in link's email (lib/auth.ts), so nothing else may mail one, check one, or spend one
 * on an email change or a password reset.
 */
const UNUSED_CODE_PATHS = [
  '/email-otp/send-verification-otp',
  '/email-otp/check-verification-otp',
  '/email-otp/verify-email',
  '/email-otp/request-password-reset',
  '/forget-password/email-otp',
  '/email-otp/reset-password',
  '/email-otp/request-email-change',
  '/email-otp/change-email',
];

export function authOptions(deps: AuthDeps) {
  return {
    appName: deps.appName,
    baseURL: deps.baseURL,
    basePath: '/api/auth',
    secret: deps.secret,
    database: deps.database,
    trustedOrigins: [deps.baseURL],
    // Password sign-in only for accounts made with scripts/create-password-user.mjs (the ChatGPT
    // directory's reviewers need a plain login); everyone else signs up with Google or X.
    emailAndPassword: { enabled: true, disableSignUp: true },
    socialProviders: {
      // Left out without credentials so better-auth does not warn on every request.
      ...(deps.google.clientId ? { google: { clientId: deps.google.clientId, clientSecret: deps.google.clientSecret, prompt: 'select_account' as const } } : {}),
      ...(deps.twitter.clientId ? { twitter: { clientId: deps.twitter.clientId, clientSecret: deps.twitter.clientSecret } } : {}),
    },
    account: {
      accountLinking: { enabled: true, allowDifferentEmails: true },
    },
    session: {
      // Long-lived browser sessions: 400 days is the longest cookie browsers keep, and any visit
      // after a day pushes the expiry out again.
      expiresIn: 400 * 24 * 3600,
      updateAge: 24 * 3600,
      cookieCache: { enabled: true, maxAge: 5 * 60 },
    },
    rateLimit: { enabled: true, storage: 'database' },
    disabledPaths: UNUSED_CODE_PATHS,
    hooks: {
      // The emailed sign-in opens an account for a new address, so a throwaway inbox gets no email:
      // no account, no signup notice, no welcome email. Anyone who already has an account signs in.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== '/sign-in/magic-link') return;
        const email = String((ctx.body as { email?: unknown } | undefined)?.email ?? '');
        if (!throwawayEmail(email)) return;
        if ((await ctx.context.internalAdapter.findUserByEmail(email)) || (await deps.accountExists(email))) return;
        // The domain alone, so a real person the list catches by mistake shows up in the logs.
        console.log('throwaway sign-up refused', email.slice(email.lastIndexOf('@') + 1).toLowerCase());
        throw new APIError('BAD_REQUEST', { code: 'THROWAWAY_EMAIL', message: THROWAWAY_EMAIL_MESSAGE });
      }),
    },
    advanced: {
      cookiePrefix: COOKIE_PREFIX,
      // Cloudflare sets this to the visitor's address and overwrites any copy the client sends. Without
      // it every visitor shared one rate-limit bucket per path: three sign-ins every ten seconds for the whole site.
      ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] },
      // A Google or X sign-in's state lives in the database for 10 minutes, but better-auth's cookie
      // holding it in the browser lasted 5, so anyone longer at the provider (a Workspace login with
      // its own sign-in and second factor) came back to "State not persisted correctly" and no
      // account: 5m53s on Nov 29, 2026. The cookie now lasts as long as the state it carries.
      cookies: { state: { attributes: { maxAge: OAUTH_STATE_TTL_S } } },
      // Migrations are applied by wrangler from migrations/; skip per-instance introspection.
      database: { validateSchema: false, generateId: 'uuid' },
    },
    plugins: [
      // Sign-in by emailed link: the only way in for someone who paid at Checkout with an address
      // no Google or X account carries (Apple Pay hands Stripe an iCloud Hide My Email relay).
      magicLink({
        // Single-use, like the code that comes with it.
        expiresIn: SIGN_IN_EMAIL_TTL,
        storeToken: 'hashed',
        // Mail scanners open every link in an email, and opening the verify endpoint spends the
        // token. The email points at our page instead, which verifies only when a person clicks.
        sendMagicLink: async ({ email, url }) => {
          const link = new URL(url);
          await deps.sendSignInLink(email, `${new URL(SIGN_IN_LINK_PATH, deps.baseURL)}?${link.searchParams}`);
        },
      }),
      // The sign-in code in the same email, typed on the page that asked for it (POST /login/code).
      // The link signs in whichever browser opens it, so an app being connected on a computer never
      // heard back when the email was read on a phone; the code signs in the browser it's typed
      // into. Six digits with three tries each, and each new email's code replaces the last.
      emailOTP({
        otpLength: 6,
        expiresIn: SIGN_IN_EMAIL_TTL,
        allowedAttempts: 3,
        storeOTP: 'hashed',
        // Its own mailer would send a code without the link; that endpoint is off (UNUSED_CODE_PATHS).
        sendVerificationOTP: async () => {
          throw new Error('sign-in codes are mailed with the sign-in link, not on their own');
        },
      }),
      // Lets API clients send the session token as `Authorization: Bearer` instead of a cookie.
      bearer(),
      // JWT access tokens (and the /jwks endpoint) the MCP OAuth provider issues and verifies.
      jwt(),
      // OAuth 2.1 authorization server for the MCP endpoint (RFC 9728 protected resource metadata,
      // PKCE, dynamic client registration so MCP clients can onboard themselves). The login and
      // consent pages are ours; the provider hands the signed authorize query to them.
      mcp({
        resource: mcpResource(deps.baseURL),
        // A week: clients that did not ask for offline_access get no refresh token, and signing
        // in every hour would make the connector useless. Consent can be revoked.
        // Resource TTLs can only shorten the provider-wide limit, whose default is one hour.
        accessTokenExpiresIn: ACCESS_TOKEN_TTL,
        resources: [
          { identifier: mcpResource(deps.baseURL), name: `${deps.appName} MCP`, accessTokenTtl: ACCESS_TOKEN_TTL },
          // The app directories' servers (routes/mcp.tsx), each a resource of its own so a host's token is bound to its URL.
          ...DIRECTORY_SERVERS.map((s) => ({ identifier: mcpResourceAt(s.path, deps.baseURL), name: `${deps.appName} for ${s.host}`, accessTokenTtl: ACCESS_TOKEN_TTL })),
          // The site itself (GET /api, credits over x402) accepts the same tokens, so agents can hold one token for both.
          { identifier: siteResource(deps.baseURL), name: `${deps.appName} API`, accessTokenTtl: ACCESS_TOKEN_TTL },
        ],
        clientRegistrationDefaultResources: [mcpResource(deps.baseURL), ...DIRECTORY_SERVERS.map((s) => mcpResourceAt(s.path, deps.baseURL)), siteResource(deps.baseURL)],
        // Active clients can renew without signing in: each refresh rotates the token for
        // another ten years. Revocation or a refresh token left unused past expiry ends access.
        refreshTokenExpiresIn: 10 * 365 * 24 * 3600,
        // The signed authorize query the login page carries (and the code) live this long; the
        // default 10 minutes sends anyone who pauses mid-sign-in (app reviewers too) back to the start.
        codeExpiresIn: 3600,
        loginPage: '/login',
        consentPage: '/oauth/consent',
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // `calls` is the resource scope: place calls and spend credits as the user.
        scopes: ['calls', 'openid', 'profile', 'email', 'offline_access'],
      }),
    ],
  } satisfies BetterAuthOptions;
}

/**
 * The MCP endpoint as an RFC 8707 resource identifier. It must be https except on
 * loopback hosts; `wrangler dev` can present the production hostname over plain http,
 * so the scheme is forced there to keep the identifier equal to the real one.
 */
export function mcpResource(baseURL: string): string {
  return canonicalUrl('/mcp', baseURL);
}

/**
 * The MCP servers listed in app directories: the directory tool set (McpDeps.surface), one path
 * per host so each host's token is bound to the URL it was listed with.
 */
export const DIRECTORY_SERVERS = [
  { path: '/chatgpt/mcp', host: 'ChatGPT', surface: 'chatgpt' },
  { path: '/claude/mcp', host: 'Claude', surface: 'claude' },
] as const;
export type McpPath = '/mcp' | (typeof DIRECTORY_SERVERS)[number]['path'];

/** An MCP endpoint, by the path it is served at, as a resource identifier. */
export function mcpResourceAt(path: McpPath, baseURL: string): string {
  return canonicalUrl(path, baseURL);
}

/** The site itself as a resource identifier (RFC 9728 root document; the audience of GET /api). */
export function siteResource(baseURL: string): string {
  return canonicalUrl('/', baseURL);
}

/** The site's origin as agents should see it (https, no trailing slash), for links in discovery documents. */
export const siteUrl = (baseURL: string): string => siteResource(baseURL).replace(/\/$/, '');

function canonicalUrl(path: string, baseURL: string): string {
  const url = new URL(path, baseURL);
  if (url.protocol === 'http:' && url.hostname !== 'localhost' && !url.hostname.startsWith('127.')) url.protocol = 'https:';
  return url.toString();
}

/** X accounts that share no email get a `*.invalid` placeholder address from better-auth. */
export function realEmail(email: string | null | undefined): string | null {
  if (!email || email.endsWith('.invalid')) return null;
  return email;
}
