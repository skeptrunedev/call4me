import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';
import type { AppEnv } from '../src/server/lib/context';
import { eventNames } from '../src/server/lib/webhook-schema';
import { accounts } from '../src/server/services/accounts';
import { callWebhooks, signingSecret } from '../src/server/services/call-webhooks';
import { webhookAccess } from '../src/server/services/webhook-access';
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
const origin = 'https://call4.me';
const url = 'https://hooks.example.com/private-path?token=hidden';
const events = ['call.question', 'call.outcome_ready'];

async function setup() {
  const db = d1();
  const env = { DB: Object.assign(db, { withSession: () => db }), CANONICAL_HOST: 'call4.me', BETTER_AUTH_SECRET: 'test-secret-that-is-long-enough-for-better-auth', APP_NAME: 'call4me' } as unknown as Env;
  const key = await accounts(db).rotateKey('acct_alice', env.BETTER_AUTH_SECRET);
  const bob = await accounts(db).rotateKey('acct_bob', env.BETTER_AUTH_SECRET);
  const app = new Hono<AppEnv>();
  app.use('*', contextStorage());
  app.use('/api/*', mcpAtRestApi);
  app.route('/', webhookApi);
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

test('webhook tools use the same subscriptions as REST, send signed tests and keep full URLs and secrets out of MCP', async (t) => {
  const { env, rpc, key, bob, request } = await setup();
  const inventory = (await rpc(key)).tools.filter((v: { name: string }) => v.name.includes('webhook'));
  assert.deepEqual(inventory.map((v) => v.name).sort(), ['call4me_create_webhook', 'call4me_delete_webhook', 'call4me_list_webhooks', 'call4me_test_webhook', 'call4me_update_webhook']);
  const tool = (name: string) => inventory.find((v) => v.name === 'call4me_' + name);
  assert.deepEqual(tool('create_webhook').inputSchema.properties.events.items.enum, eventNames);
  assert.equal(tool('list_webhooks').annotations.readOnlyHint, true);
  assert.equal(tool('test_webhook').annotations.openWorldHint, true);
  assert.equal(tool('delete_webhook').annotations.destructiveHint, true);
  for (const path of ['/claude/mcp', '/chatgpt/mcp']) assert.doesNotMatch(JSON.stringify(await rpc(key, undefined, {}, path)), /call4me_\w+_webhook/);
  const created = await rpc('', 'create_webhook', { url, events }, '/mcp/' + key);
  const { id, host, settings_url } = created.structuredContent;
  assert.match(id, /^wh_/);
  assert.equal(settings_url, origin + '/account/webhooks#' + id);
  assert.equal(host, 'hooks.example.com');
  const rest = () => request('/api/webhooks', { headers: { authorization: 'Bearer ' + key } }).then((r) => r.json());
  assert.deepEqual((await rest()).webhooks, [{ id, url, events, last_attempt: null }]);
  const secret = await signingSecret(env, id);
  const webhook = { webhook_id: id };
  assert.deepEqual((await rpc(bob, 'list_webhooks')).structuredContent.webhooks, []);
  for (const name of ['update_webhook', 'test_webhook', 'delete_webhook']) {
    const denied = await rpc(bob, name, name === 'update_webhook' ? { ...webhook, events } : webhook);
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /no such webhook/);
  }
  const updated = await rpc(key, 'update_webhook', { ...webhook, events: ['call.failed'] }, '/api/calls');
  assert.deepEqual((await rest()).webhooks[0].events, ['call.failed']);
  const sent = t.mock.method(globalThis, 'fetch', (target: string, init: RequestInit) => {
    assert.equal(target, url);
    const headers = new Headers(init.headers);
    const body = String(init.body);
    assert.equal(JSON.parse(body).type, 'webhook.test');
    assert.equal(JSON.parse(body).call_id, undefined);
    assert.equal(headers.get('call4me-signature'), createHmac('sha256', secret).update(headers.get('call4me-timestamp') + '.' + body).digest('hex'));
    return new Response(null, { status: 204 });
  });
  const ping = await rpc(key, 'test_webhook', webhook);
  assert.deepEqual(ping.structuredContent, { id, delivered: true, status: 204 });
  assert.match((await rpc(key, 'test_webhook', webhook)).content[0].text, /30 seconds/);
  assert.equal(sent.mock.callCount(), 1);
  const listed = await rpc(key, 'list_webhooks');
  assert.equal(listed.structuredContent.webhooks[0].last_attempt.status, 204);
  assert.match(listed.content[0].text, /HTTP 204/);
  const duplicate = await rpc(key, 'create_webhook', { url, events });
  assert.equal(duplicate.isError, true);
  assert.doesNotMatch(JSON.stringify([created, listed, updated, ping, duplicate]), new RegExp('private-path|hidden|signing_secret|' + secret));
  assert.equal((await rpc(key, 'delete_webhook', webhook)).structuredContent.removed, true);
  assert.deepEqual((await rest()).webhooks, []);
});

test('MCP rejects invalid subscriptions and edits without changing saved events', async () => {
  const { rpc, key, env } = await setup();
  for (const args of [{ url: 'http://localhost', events }, { url, events: [] }, { url, events: ['call.bad'] }, { url, events: [...events, ...events] }]) {
    assert.equal((await rpc(key, 'create_webhook', args)).isError, true);
  }
  const hooks = callWebhooks(env, 'acct_alice');
  assert.deepEqual(await hooks.list(), []);
  const { id } = await hooks.create({ url, events });
  const edit = await rpc(key, 'update_webhook', { webhook_id: id, events: ['call.busy'], url: 'https://other.example.org' });
  assert.equal(edit.isError, true);
  assert.deepEqual((await hooks.list())[0].events, events);
});

// Register a real MCP client and take it through browser sign in, consent and PKCE exchange.
async function signedIn(t: TestContext, request: Awaited<ReturnType<typeof setup>>['request']) {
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
  return { connect, settings };
}

test('OAuth webhook management is off until approved for that app, and revocation takes effect on the next request', async (t) => {
  const { db, rpc, request } = await setup();
  const { connect, settings } = await signedIn(t, request);
  const { token, client_id } = await connect();
  const other = await connect();
  const directory = await connect(origin + '/claude/mcp');
  const access = webhookAccess(db, 'acct_alice', origin);
  const apps = await access.apps();
  assert.equal(apps.length, 2);
  const { id } = apps.find((a) => a.clientId === client_id)!;
  const html = await (await settings()).text();
  assert.ok(html.includes(client_id));
  assert.ok(!html.includes(directory.client_id));
  assert.match(html, /allow webhook access/);
  assert.equal((await settings('allow', id, 'https://other.example')).status, 403);
  await assert.rejects(webhookAccess(db, 'acct_bob', origin).set(id, true), /no longer available/);
  const denied = await rpc(token, 'create_webhook', { url, events });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /account\/webhooks#mcp/);
  assert.ok(denied.content[0].text.includes(client_id));
  assert.equal((await rpc(token, 'list_webhooks', {}, '/api/calls')).isError, true);
  assert.equal((await settings('allow', id)).status, 303);
  assert.match(await (await settings()).text(), /revoke access/);
  assert.equal((await rpc(other.token, 'list_webhooks')).isError, true);
  assert.doesNotMatch(JSON.stringify(await rpc(directory.token, undefined, {}, '/api/calls')), /call4me_list_webhooks/);
  assert.equal((await request('/api/webhooks', { headers: { authorization: 'Bearer ' + token } })).status, 401);
  const created = await rpc(token, 'create_webhook', { url, events });
  assert.equal(created.structuredContent.host, 'hooks.example.com');
  assert.equal((await rpc(token, 'list_webhooks', {}, '/api/calls')).structuredContent.webhooks.length, 1);
  assert.equal((await settings('revoke', id)).status, 303);
  assert.equal((await rpc(token, 'delete_webhook', { webhook_id: created.structuredContent.id })).isError, true);
  assert.equal((await rpc(token, 'list_webhooks')).isError, true);
  assert.equal((await settings('allow', id)).status, 303);
  await db.prepare('DELETE FROM oauthConsent WHERE id = ?').bind(id).run();
  assert.equal((await rpc(token, 'list_webhooks')).isError, true);
  assert.equal(await db.prepare('SELECT * FROM webhook_mcp_grants').first(), null);
});
