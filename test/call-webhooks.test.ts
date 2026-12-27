import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';
import type { AppEnv } from '../src/server/lib/context';
import { sha256Hex } from '../src/server/lib/keys';
import { eventNames, webhookPayload, webhookUrl } from '../src/server/lib/webhook-schema';
import { webhookApi, webhookSettings } from '../src/server/routes/call-webhooks';
import { accounts } from '../src/server/services/accounts';
import { callStore } from '../src/server/services/call-store';
import { callWebhooks, deliverCallWebhooks } from '../src/server/services/call-webhooks';
import { d1 } from './sqlite-d1';
import { executionCtx, installEdgeCache } from './edge-cache';

installEdgeCache();
const url = 'https://hooks.example.com/calls?token=private';
const events = ['call.answered', 'call.completed'];
const key = 'cb_live_' + 'a'.repeat(32);

function setup() {
  const db = d1();
  const env = { DB: Object.assign(db, { withSession: () => db }), BETTER_AUTH_SECRET: 'test-secret' } as unknown as Env;
  const alice = callWebhooks(env, 'acct_alice');
  const bob = callWebhooks(env, 'acct_bob');
  const create = (id = 'call_first', account = 'acct_alice', inbound = false) => db.prepare(
    `INSERT INTO calls (id, account_id, direction, to_number, business, goal, brief, status, created_at)
     VALUES (?, ?, ?, '+15555550100', 'sensitive', 'private', '{}', ?, ?)`,
  ).bind(id, account, inbound ? 'inbound' : 'outbound', inbound ? 'dialing' : 'queued', Date.now()).run();
  const pending = async () => (await db.prepare('SELECT event FROM call_webhook_deliveries ORDER BY rowid').all<{ event: string }>()).results.map((r) => r.event);
  return { db, env, alice, bob, create, pending, calls: callStore(db) };
}

test('only future events on the right account, including pickup before dialing and the first recap', async () => {
  const { db, alice, create, calls, pending } = setup();
  await create('call_old');
  assert.deepEqual(await pending(), []);
  await alice.create({ url, events: eventNames });
  await create('call_other', 'acct_bob');
  await create();
  await calls.dialing('call_first', 'carrier');
  await calls.answered('call_first');
  await calls.answered('call_first');
  await calls.audioArrived('call_first', Date.now());
  await calls.ask('call_first', 'what is the private code?');
  await calls.finish('call_first', { status: 'completed', pricePerMinuteCents: 25 });
  await calls.finish('call_first', { status: 'completed', pricePerMinuteCents: 25 });
  for (let i = 0; i < 2; i++) await calls.saveOutcome('call_first', { result: 'done', summary: 'private' });
  await db.prepare("UPDATE calls SET outcome = NULL WHERE id = 'call_first'").run();
  assert.deepEqual(await pending(), ['call.created', 'call.dialing', 'call.answered', 'call.question', 'call.completed', 'call.outcome_ready']);
  await create('call_fast');
  await calls.answered('call_fast');
  await calls.dialing('call_fast', 'late');
  await calls.finish('call_fast', { status: 'completed', pricePerMinuteCents: 25 });
  assert.deepEqual((await pending()).slice(6), ['call.created', 'call.answered', 'call.failed']); // audio never arrived
  for (const status of ['busy', 'no_answer'] as const) {
    await create(status);
    await calls.finish(status, { status, pricePerMinuteCents: 25 });
    assert.equal((await pending()).at(-1), 'call.' + status);
  }
});

test('signed POST reaches an HTTP receiver once under competing claims. Retry keeps its id and snapshot', async (t) => {
  const { env, alice, create, calls, pending } = setup();
  const { signing_secret } = await alice.create({ url, events: ['call.question'] });
  await create('call_in', 'acct_alice', true);
  await calls.answered('call_in');
  const question = await calls.ask('call_in', 'private');
  await calls.finish('call_in', { status: 'failed', pricePerMinuteCents: 25 });
  const received: { body: string; signature: string; timestamp: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push({ body, signature: String(req.headers['call4me-signature']), timestamp: String(req.headers['call4me-timestamp']) });
    res.writeHead(received.length === 1 ? 503 : 204).end();
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (target: string, opts: RequestInit) => {
    assert.equal(target, url);
    assert.equal(opts.method, 'POST');
    assert.equal(opts.redirect, 'manual');
    assert.ok(opts.signal);
    return fetchHttp('http://127.0.0.1:' + address.port, opts);
  });
  const at = Date.now();
  await Promise.all([deliverCallWebhooks(env, 'call_in', at), deliverCallWebhooks(env, undefined, at)]);
  assert.equal(received.length, 1);
  await deliverCallWebhooks(env, undefined, at + 59_999);
  assert.equal(received.length, 1);
  assert.equal((await alice.list())[0].last_attempt?.status, 503);
  await deliverCallWebhooks(env, undefined, at + 60_000);
  assert.equal(received.length, 2);
  assert.equal(received[0].body, received[1].body);
  for (const { body, signature, timestamp } of received) {
    assert.equal(createHmac('sha256', signing_secret).update(timestamp + '.' + body).digest('hex'), signature);
    assert.doesNotMatch(body, /private|sensitive|155555|acct_|carrier/);
    const event = webhookPayload.parse(JSON.parse(body));
    assert.deepEqual(event, { id: event.id, type: 'call.question', occurred_at: event.occurred_at, call_id: 'call_in', status: 'in_progress', direction: 'inbound', question_id: question });
  }
  assert.equal((await alice.list())[0].last_attempt?.status, 204);
  assert.deepEqual(await pending(), []);
});

test('edits, removal, ownership transfers, and deletion cancel queued attempts', async () => {
  const { db, alice, bob, create, calls, pending } = setup();
  const hook = await alice.create({ url, events });
  const other = await alice.create({ url: url + '2', events: ['call.answered'] });
  assert.notEqual(hook.signing_secret, other.signing_secret);
  await assert.rejects(bob.remove(hook.id), /no such/);
  await assert.rejects(bob.update(hook.id, { events }), /no such/);
  await assert.rejects(bob.test(hook.id), /no such/);
  assert.deepEqual(await bob.list(), []);
  await create();
  await calls.answered('call_first');
  assert.deepEqual(await pending(), ['call.answered', 'call.answered']);
  await alice.update(hook.id, { events: ['call.completed'] });
  await alice.update(hook.id, { events });
  assert.deepEqual(await pending(), ['call.answered']);
  await alice.remove(other.id);
  assert.deepEqual(await pending(), []);
  for (const change of ["account_id = 'acct_bob'", 'delete_requested_at = 1', 'purged_at = 1']) {
    await create(change);
    await calls.answered(change);
    assert.deepEqual(await pending(), ['call.answered']);
    await db.prepare('UPDATE calls SET ' + change + ' WHERE id = ?').bind(change).run();
    assert.deepEqual(await pending(), []);
  }
});

test('refuse unsafe destinations, redirects, unknown events and duplicate endpoints. Stop after five attempts', async (t) => {
  const { env, alice, create, pending } = setup();
  for (const bad of ['http://example.com', 'https://127.1', 'https://2130706433', 'https://[::1]', 'https://169.254.169.254', 'https://a.localhost', 'https://a.internal', 'https://host', 'https://name:pass@host.org', 'https://host.org/#x', 'https://host.org:5000']) {
    assert.equal(webhookUrl(bad), null, bad);
  }
  for (const invalid of [[], ['call.answered', 'call.answered'], ['call.unknown'], 'call.failed']) await assert.rejects(alice.create({ url, events: invalid }));
  const hook = await alice.create({ url, events: ['call.created'] });
  await assert.rejects(alice.create({ url, events }), /different URL/);
  await create();
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', (_: string, init: RequestInit) => {
    assert.equal(init.redirect, 'manual');
    if (++attempts === 1) throw new Error('connection failed');
    return Response.redirect('https://another.example');
  });
  const at = Date.now();
  for (const minutes of [0, 1, 6, 21, 51, 100]) await deliverCallWebhooks(env, undefined, at + minutes * 60_000);
  assert.equal(attempts, 5);
  assert.deepEqual(await pending(), []);
  const last = (await alice.list())[0].last_attempt;
  assert.equal(last?.status, 302);
  assert.equal(last?.retry_at, null);
  await alice.remove(hook.id);
});

test('API requires a key. Browser writes require a session and same origin. A ping carries no call data', async (t) => {
  const { db, env, alice } = setup();
  await db.prepare("UPDATE accounts SET key_hash = ? WHERE id = 'acct_alice'").bind(await sha256Hex(key)).run();
  const app = new Hono<AppEnv>();
  app.use('*', contextStorage());
  app.route('/', webhookApi);
  app.use('*', async (c, next) => {
    c.set('account', c.req.header('cookie') ? await accounts(db).byId('acct_alice') : null);
    await next();
  });
  app.route('/', webhookSettings);
  const api = (method: string, path = '', payload?: unknown, token = key) => app.request('https://call4.me/api/webhooks' + path, {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(payload),
  }, env, executionCtx);
  const browser = (body?: string, origin = 'https://call4.me', cookie = 'login') => app.request('https://call4.me/account/webhooks', {
    method: body ? 'POST' : 'GET', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' }, body,
  }, env, executionCtx);
  assert.equal((await browser(undefined, undefined, '')).status, 302);
  assert.equal((await browser('action=create', 'https://other.example')).status, 403);
  assert.equal((await api('GET', '', undefined, '')).status, 401);
  assert.equal((await api('POST', '', { url, events }, 'app.oauth.token')).status, 401);
  assert.equal((await api('POST', '', { url, events: [] })).status, 400);
  const res = await api('POST', '', { url, events });
  assert.equal(res.status, 201);
  assert.match(res.headers.get('cache-control')!, /no-store/);
  const { id, signing_secret } = await res.json();
  assert.ok(signing_secret);
  assert.ok(!(await (await api('GET')).text()).includes(signing_secret));
  assert.equal((await api('PATCH', '/' + id, { events: ['call.busy'] })).status, 200);
  const settings = await browser();
  assert.match(settings.headers.get('cache-control')!, /no-store/);
  const html = await settings.text();
  assert.ok(html.includes(signing_secret));
  assert.doesNotMatch(html, /analytics.ahrefs.com|googletagmanager/);
  assert.equal((await browser('action=update&id=' + id)).status, 400);
  assert.deepEqual((await alice.list())[0].events, ['call.busy']);
  let payload;
  t.mock.method(globalThis, 'fetch', (_: string, init: RequestInit) => {
    payload = JSON.parse(String(init.body));
    return new Response(null, { status: 200 });
  });
  assert.equal((await browser('action=test&id=' + id)).status, 303);
  assert.equal(payload.type, 'webhook.test');
  assert.equal(payload.call_id, undefined);
  assert.equal((await browser('action=test&id=' + id)).status, 429);
  assert.equal((await api('DELETE', '/' + id)).status, 204);
  assert.deepEqual(await alice.list(), []);
});

test('one unreadable URL stays removable, has bounded retries and never blocks another endpoint', async (t) => {
  const { env, db, alice, create, pending } = setup();
  const events = ['call.created'];
  const bad = await alice.create({ url, events });
  const good = await alice.create({ url: 'https://working.example.org/', events });
  await db.prepare("UPDATE call_webhooks SET url_sealed = 'unreadable' WHERE id = ?").bind(bad.id).run();
  await create();
  const sent = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const at = Date.now();
  await deliverCallWebhooks(env, undefined, at);
  assert.equal(sent.mock.callCount(), 1);
  const rows = await alice.list();
  assert.equal(rows.find((h) => h.id === good.id)?.last_attempt?.status, 204);
  assert.equal(rows.find((h) => h.id === bad.id)?.url, null);
  assert.deepEqual(await pending(), ['call.created']);
  for (const minutes of [1, 6, 21, 51]) await deliverCallWebhooks(env, undefined, at + minutes * 60_000);
  assert.deepEqual(await pending(), []);
  await alice.remove(bad.id);
  assert.equal((await alice.list()).length, 1);
});
