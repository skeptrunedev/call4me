import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';
import type { AppEnv } from '../src/server/lib/context';
import { accounts } from '../src/server/services/accounts';
import { d1 } from './sqlite-d1';
import { executionCtx, installEdgeCache } from './edge-cache';

installEdgeCache();
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'data:text/javascript,export class DurableObject {}', shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { mcp, mcpAtRestApi, directoryMcp } = await import('../src/server/routes/mcp');
const { mountAuth, sessionAccount } = await import('../src/server/lib/auth');
const { authRoutes } = await import('../src/server/routes/auth');
const { webhookApi, webhookSettings } = await import('../src/server/routes/call-webhooks');
const { textApi, texts } = await import('../src/server/routes/texts');
export const origin = 'https://call4.me';

export async function setup() {
  const db = d1();
  const env = { DB: Object.assign(db, { withSession: () => db }), CANONICAL_HOST: 'call4.me', BETTER_AUTH_SECRET: 'test-secret-that-is-long-enough-for-better-auth', APP_NAME: 'call4me' } as unknown as Env;
  const key = await accounts(db).rotateKey('acct_alice', env.BETTER_AUTH_SECRET);
  const bob = await accounts(db).rotateKey('acct_bob', env.BETTER_AUTH_SECRET);
  const app = new Hono<AppEnv>();
  app.use('*', contextStorage());
  app.use('/api/*', mcpAtRestApi);
  app.route('/', webhookApi);
  app.route('/', textApi);
  mountAuth(app);
  app.route('/mcp', mcp);
  app.route('/claude/mcp', directoryMcp('/claude/mcp', 'claude'));
  app.route('/chatgpt/mcp', directoryMcp('/chatgpt/mcp', 'chatgpt'));
  app.use('*', async (c, next) => {
    c.set('account', await sessionAccount(c));
    await next();
  });
  app.route('/', authRoutes);
  app.route('/', webhookSettings);
  app.route('/', texts);
  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('cf-connecting-ip', '203.0.113.1');
    return app.request(origin + path, { ...init, headers }, env, executionCtx);
  };
  const rpc = async (token: string, name?: string, args = {}, path = '/mcp') => {
    const res = await request(path, {
      method: 'POST',
      headers: { host: 'call4.me', authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list', params: name ? { name: 'call4me_' + name, arguments: args } : {} }),
    });
    const body = await res.text();
    assert.equal(res.status, 200, body);
    const message = JSON.parse(body.startsWith('{') ? body : body.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
    assert.equal(message.error, undefined, JSON.stringify(message.error));
    return message.result;
  };
  return { db, env, key, bob, rpc, request };
}

// Register a real MCP client and take it through browser sign in, consent and PKCE exchange.
export async function signedIn(t: TestContext, request: Awaited<ReturnType<typeof setup>>['request']) {
  let code = '';
  t.mock.method(console, 'log', (line: unknown) => {
    code = /sign-in code: (\d{6})/.exec(String(line))?.[1] ?? code;
  });
  const email = 'alice@example.com';
  await request('/login/email', { method: 'POST', headers: { origin }, body: new URLSearchParams({ email }) });
  assert.ok(code);
  const signedIn = await request('/login/code', { method: 'POST', headers: { origin }, body: new URLSearchParams({ email, code }) });
  assert.equal(signedIn.status, 303);
  const cookie = signedIn.headers.getSetCookie().map((v) => v.split(';')[0]).join('; ');
  const connect = async (resource = origin + '/mcp') => {
    const redirect_uri = 'http://127.0.0.1:8765/callback';
    const registration = await request('/api/auth/oauth2/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test connector', redirect_uris: [redirect_uri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', application_type: 'native' }),
    });
    const client = await registration.json();
    assert.ok(client.client_id, JSON.stringify(client));
    const client_id = client.client_id;
    const code_verifier = randomBytes(32).toString('base64url');
    const code_challenge = createHash('sha256').update(code_verifier).digest('base64url');
    const params = new URLSearchParams({ client_id, redirect_uri, resource, response_type: 'code', scope: 'calls offline_access', code_challenge, code_challenge_method: 'S256', state: 'test' });
    const auth = await request('/api/auth/oauth2/authorize?' + params, { headers: { cookie, accept: 'text/html' } });
    const consent = new URL(auth.headers.get('location')!, origin);
    assert.equal(consent.pathname, '/oauth/consent', consent.searchParams.get('error_description') ?? await auth.text());
    const allowed = await request('/oauth/consent', {
      method: 'POST', headers: { cookie, origin }, body: new URLSearchParams({ oauth_query: consent.search.slice(1), decision: 'allow' }),
    });
    assert.equal(allowed.status, 303, await allowed.text());
    const code = new URL(allowed.headers.get('location')!).searchParams.get('code');
    assert.ok(code);
    const token = await request('/api/auth/oauth2/token', {
      method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, code_verifier, redirect_uri, resource }),
    });
    const result = await token.json();
    assert.ok(result.access_token, JSON.stringify(result));
    return { token: result.access_token, client_id };
  };
  const settings = (action?: string, id = '', from = origin) => request('/account/webhooks', {
    method: action ? 'POST' : 'GET', headers: { cookie, origin: from }, body: action ? new URLSearchParams({ action, id }) : undefined,
  });
  return { connect, settings, cookie };
}
