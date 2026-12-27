import { Hono, type MiddlewareHandler } from 'hono';
import { createMcpHandler, hostHeaderValidationResponse } from '@modelcontextprotocol/server';
import { AuthUnavailable, bearerIdentity, bearerToken, challenge, checking, looksLikeJwt, sessionAccount, tokenIdentity, unavailable, verifyMcpToken, type BearerIdentity, type McpPath } from '../lib/auth';
import { mcpResource, siteResource } from '../lib/auth-options';
import { callsPath } from '../lib/call-schema';
import { legacyHosts, origin, stripeFor, viewerKey, type AppContext, type AppEnv } from '../lib/context';
import { describeKey, normalizeKey } from '../lib/keys';
import { installPrompt } from '../lib/prompts';
import { accounts } from '../services/accounts';
import type { Surface } from '../services/intake';
import { createCall4meServer, withCurrentToolNames } from '../mcp/server';
import { numbers } from '../services/numbers';
import { pricePerMinute } from '../services/dialer';
import { McpPage } from '../views/account';

/**
 * The MCP endpoint. The key rides in the path (/mcp/<key>) so one URL works in every
 * client, including the ones whose connector UI has no header field; a Bearer header on
 * /mcp works too. Stateless: a fresh McpServer per request.
 */
export const mcp = new Hono<AppEnv>();

/** DNS-rebinding guard the MCP spec asks for: only our own hostnames may address the endpoint. */
const allowedHosts = (c: AppContext) => [c.env.CANONICAL_HOST, ...legacyHosts(c.env), 'localhost', '127.0.0.1', '[::1]'].filter(Boolean);

/** A credential the database couldn't check: try again shortly, not sign in again (lib/auth.ts AuthUnavailable). */
function unavailableHere(err: AuthUnavailable): Response {
  console.warn('mcp credential not checked', err.message);
  return unavailable(true);
}

// /api/calls also accepts tokens issued for the app directories. Keep those
// tokens on the directories' webhook policy even on this compatibility path.
function webhookAuth(c: AppContext, { claims }: BearerIdentity) {
  if (claims === null) return 'key' as const;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (typeof claims.client_id === 'string' && (audiences.includes(mcpResource(origin(c))) || audiences.includes(siteResource(origin(c))))) {
    return { clientId: claims.client_id };
  }
}

async function serve(c: AppContext, identity: BearerIdentity, surface: Surface = 'agents'): Promise<Response> {
  const rejected = hostHeaderValidationResponse(c.req.raw, allowedHosts(c));
  if (rejected) return rejected;
  const handler = createMcpHandler(() => createCall4meServer({ env: c.env, ctx: c.executionCtx, origin: origin(c), account: identity.account, stripe: () => stripeFor(c), surface, webhookAuth: webhookAuth(c, identity) }), {
    legacy: 'stateless',
    onerror: (err) => console.warn('mcp', String(err)),
  });
  return handler.fetch(await withCurrentToolNames(c.req.raw));
}

// Codex's OAuth discovery probe sends MCP-Protocol-Version without Accept. Returning HTML
// to that probe makes it mistake /mcp for resource metadata and fall back to the wrong issuer.
// Browsers and link unfurlers still get the install page; protocol requests get MCP auth.
const wantsHtml = (c: AppContext) =>
  !(c.req.header('accept') ?? '').includes('text/event-stream') && !c.req.raw.headers.has('mcp-protocol-version');

// The install page. /mcp is mounted ahead of the session middleware (MCP requests carry
// their own auth), so the page looks up the viewer itself to put their key in the prompt.
mcp.get('/', async (c) => {
  if (!wantsHtml(c)) return authorized(c, '/mcp', 'agents');
  const account = await sessionAccount(c);
  const [key, owned] = await Promise.all([viewerKey(c, account), account ? numbers(c.env).views(account.id) : []]);
  return c.html(<McpPage signedIn={Boolean(account)} pricePerMinuteCents={pricePerMinute(c.env)} installPrompt={installPrompt(origin(c), key)} origin={origin(c)} apiKey={key} numbers={owned} />);
});

/**
 * An OAuth access token from our provider for this endpoint's resource (clients that sign in
 * through the browser), or an API key as a Bearer token. No token: the RFC 9728 challenge that
 * starts sign-in.
 */
async function authorized(c: AppContext, path: McpPath, surface: Surface): Promise<Response> {
  const raw = bearerToken(c);
  if (!raw) return challenge(c, 'sign in to call4me to use this server', undefined, path);
  const token = normalizeKey(raw);
  if (looksLikeJwt(token)) {
    let why = 'it belongs to no account';
    try {
      const identity = await checking(async () => tokenIdentity(c, await verifyMcpToken(c, token, path)));
      if (identity) return serve(c, identity, surface);
    } catch (err) {
      if (err instanceof AuthUnavailable) return unavailableHere(err);
      why = String(err);
      console.warn('mcp token rejected', why);
    }
    return challenge(c, `access token not accepted (${token.length} characters): ${why}`, 'invalid_token', path);
  }
  try {
    const account = await checking(() => accounts(c.env.DB).byKey(raw, c.env.BETTER_AUTH_SECRET));
    return account ? serve(c, { account, claims: null }, surface) : challenge(c, `call4me key not accepted: ${describeKey(raw)}`, 'invalid_token', path);
  } catch (err) {
    if (err instanceof AuthUnavailable) return unavailableHere(err);
    throw err;
  }
}

mcp.all('/', (c) => authorized(c, '/mcp', 'agents'));

/**
 * /mcp/<key>: the key rides in the URL for clients whose connector UI can't sign in or set headers.
 * Such a URL is a credential, so no search engine may index it wherever someone pastes it.
 */
mcp.use('/:key', async (c, next) => {
  await next();
  c.header('x-robots-tag', 'noindex, nofollow');
});
mcp.get('/:key', (c) => (wantsHtml(c) ? c.redirect('/mcp', 302) : c.text('POST MCP requests here', 405)));
mcp.all('/:key', async (c) => {
  const raw = c.req.param('key');
  const account = await checking(() => accounts(c.env.DB).byKey(raw, c.env.BETTER_AUTH_SECRET)).catch((err) => (err instanceof AuthUnavailable ? unavailableHere(err) : Promise.reject(err)));
  if (account instanceof Response) return account;
  if (!account) return c.json({ jsonrpc: '2.0', error: { code: -32001, message: `call4me key not accepted: ${describeKey(raw)}. Your key is at ${origin(c)}/account, or use ${origin(c)}/mcp and sign in.` }, id: null }, 401);
  return serve(c, { account, claims: null });
});

/**
 * A server listed in an app directory (DIRECTORY_SERVERS: /chatgpt/mcp, /claude/mcp). Same
 * accounts and sign-in, its own OAuth resource, and that directory's tool set (McpDeps.surface).
 */
export function directoryMcp(path: McpPath, surface: Surface): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get('/', (c) => (wantsHtml(c) ? c.redirect('/mcp', 302) : authorized(c, path, surface)));
  app.all('/', (c) => authorized(c, path, surface));
  return app;
}

/** An MCP message: JSON-RPC 2.0 with a method, alone or in a batch. */
const isMcpMessage = (body: unknown): boolean =>
  Array.isArray(body) ? body.some(isMcpMessage) : typeof body === 'object' && body !== null && (body as { jsonrpc?: unknown }).jsonrpc === '2.0' && typeof (body as { method?: unknown }).method === 'string';

/**
 * A request in the MCP protocol rather than REST: a JSON-RPC message, or the stream a client opens
 * with a GET (REST never asks for an event stream) or a request carrying an MCP session header.
 */
async function isMcpRequest(c: AppContext): Promise<boolean> {
  if (c.req.method === 'POST') return isMcpMessage(await c.req.raw.clone().json().catch(() => null));
  return (c.req.header('accept') ?? '').includes('text/event-stream') || c.req.raw.headers.has('mcp-protocol-version') || c.req.raw.headers.has('mcp-session-id');
}

/**
 * /api/calls as an MCP server, with the credentials the REST API takes there: an API key, or an
 * OAuth token for the site or one of the MCP servers. Without one, the REST API's own challenge, so
 * a client signs in through the site's resource, as connectors set up with this URL already did.
 */
async function mcpAtCalls(c: AppContext): Promise<Response> {
  const identity = await bearerIdentity(c).catch((err) => (err instanceof AuthUnavailable ? unavailableHere(err) : Promise.reject(err)));
  if (identity instanceof Response) return identity;
  console.log(`mcp at ${c.req.path} ${identity ? `account=${identity.account.id}` : 'without a credential'}`);
  if (identity) return serve(c, identity);
  return bearerToken(c)
    ? challenge(c, 'credential not accepted: sign in again, or use a call4me API key', 'invalid_token', '/')
    : challenge(c, 'sign in to call4me to use this server', undefined, '/');
}

/**
 * MCP clients pointed at the REST API. People paste /api/calls, the address the REST docs show,
 * into MCP clients: a claude.ai connector set up with it signed in and then failed every handshake
 * for days (Nov 22-24, 2026), because claude.ai shows its user a failed connection, not the error
 * naming /mcp, so it is an MCP server too and such a connector just works. An MCP message to any
 * other /api route is answered in JSON-RPC with where the MCP server is. /api/auth is
 * better-auth's, which never takes JSON-RPC.
 */
export const mcpAtRestApi: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.path === callsPath) return (await isMcpRequest(c)) ? mcpAtCalls(c) : next();
  if (c.req.method !== 'POST' || c.req.path.startsWith('/api/auth/')) return next();
  const body: unknown = await c.req.raw.clone().json().catch(() => null);
  if (!isMcpMessage(body)) return next();
  console.log(`mcp message at ${c.req.path}, pointed to /mcp`);
  const id = Array.isArray(body) ? null : ((body as { id?: unknown }).id ?? null);
  return c.json({ jsonrpc: '2.0', id, error: { code: -32600, message: `${c.req.path} is call4me's REST API, not its MCP server: connect your MCP client to ${origin(c)}/mcp` } }, 400);
};
