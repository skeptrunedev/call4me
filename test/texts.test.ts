import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';
import type { AppEnv } from '../src/server/lib/context';
import { DAILY_LIMIT, RECIPIENT_LIMIT, TEXT_LIMIT, TEXT_PERMISSION } from '../src/server/lib/text-schema';
import { texts } from '../src/server/routes/texts';
import { webhooks } from '../src/server/routes/webhooks';
import { accounts } from '../src/server/services/accounts';
import { executionCtx, installEdgeCache } from './edge-cache';
import { d1 } from './sqlite-d1';

installEdgeCache();
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const origin = 'https://call4.me';
const path = '/account/texts?inbox=alice';
const number = '+14155550111';
const peer = '+12025550123';
const form = { nonce: 'a'.repeat(32), permission: 'on', to: peer, text: 'Please confirm my reservation.' };
const iso = (ms: number) => new Date(ms).toISOString();

async function setup(t: TestContext) {
  const db = d1();
  const env = {
    DB: Object.assign(db, { withSession: () => db }), BETTER_AUTH_SECRET: 'test', TELNYX_API_KEY: 'test',
    TELNYX_PUBLIC_KEY: Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64'),
  } as unknown as Env;
  await db.exec(`INSERT INTO numbers(id, account_id, phone_number, country, number_type, monthly_cents, status, created_at) VALUES
      ('n1', 'acct_alice', '${number}', 'US', 'local', 100, 'active', 0),
      ('n2', 'acct_bob', '+14155550112', 'US', 'local', 100, 'active', 0);
    INSERT INTO sms_inboxes(id, number_id, profile_id, enabled_at, sending) VALUES
      ('alice', 'n1', 'p1', 1000, 1), ('bob', 'n2', 'p2', 1000, 0)`);
  const carrier = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { id: 'out', to: [{ status: 'queued' }] } }));
  const app = new Hono<AppEnv>();
  app.use('*', contextStorage());
  app.route('/webhooks', webhooks);
  app.use('*', async (c, next) => {
    const cookie = c.req.header('cookie');
    c.set('account', cookie ? await accounts(db).byId(cookie) : null);
    await next();
  });
  app.route('/', texts);
  const browser = (url = path, fields?: Record<string, string>, cookie = 'acct_alice', source = origin) => app.request(origin + url, {
    method: fields ? 'POST' : 'GET', headers: { cookie, origin: source }, body: fields && new URLSearchParams(fields),
  }, env, executionCtx);

  async function hook(event_type: string, payload: object, invalid?: 'tamper' | 'stale') {
    const body = JSON.stringify({ data: { event_type, occurred_at: iso(Date.now()), payload: { type: 'SMS', messaging_profile_id: 'p1', ...payload } } });
    const timestamp = String(Math.floor(Date.now() / 1000) - (invalid === 'stale' ? 600 : 0));
    const signature = sign(null, Buffer.from(timestamp + '|' + body), privateKey).toString('base64');
    const response = await app.request(origin + '/webhooks/telnyx/messages', {
      method: 'POST', body: invalid === 'tamper' ? body + ' ' : body,
      headers: { 'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': signature, 'content-type': 'application/json' },
    }, env, executionCtx);
    assert.equal(response.status, invalid ? 400 : 200);
  }
  const receive = (id: string, text: string, extra = {}, invalid?: 'tamper' | 'stale') => hook('message.received', {
    id, text, direction: 'inbound', from: { phone_number: peer }, to: [{ phone_number: number }], ...extra,
  }, invalid);
  const receipt = (status: string, extra = {}) => hook(status === 'sent' ? 'message.sent' : 'message.finalized', {
    id: 'out', direction: 'outbound', from: { phone_number: number }, to: [{ phone_number: peer, status }], ...extra,
  });
  const rows = async () => (await db.prepare('SELECT * FROM sms_messages ORDER BY seq').all<{
    body_sealed: string; status: string; permission: string; request_id: string; provider_id: string;
  }>()).results;
  return { db, browser, carrier, receive, receipt, rows };
}

test('only a signed SMS for the active assignment reaches its owner, once and safely escaped', async (t) => {
  const { browser, receive, rows, carrier } = await setup(t);
  await receive('tampered', 'bad', {}, 'tamper');
  await receive('stale', 'bad', {}, 'stale');
  await receive('before', 'bad', { received_at: iso(999) });
  await receive('wrong', 'bad', { messaging_profile_id: 'p2' });
  await receive('mms', 'bad', { type: 'MMS' });
  await Promise.all([receive('in', 'private <script>'), receive('in', 'private <script>')]);
  const saved = await rows();
  assert.deepEqual(saved.map((m) => m.provider_id), ['in']);
  assert.doesNotMatch(saved[0].body_sealed, /private/);
  const page = await browser();
  assert.match(page.headers.get('cache-control')!, /no-store/);
  assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  const html = await page.text();
  assert.match(html, /private &lt;script&gt;/);
  assert.doesNotMatch(html, /googletagmanager|analytics.ahrefs.com|private <script>/);
  const thread = /thread=([a-z0-9]+)/.exec(html)![1];
  assert.match(await (await browser(path + '&thread=' + thread)).text(), /private &lt;script&gt;/);
  assert.equal((await browser(path, undefined, '')).status, 302);
  assert.equal((await browser(path, undefined, 'acct_bob')).status, 404);
  assert.equal((await browser('/account/texts?inbox=bob&thread=' + thread, undefined, 'acct_bob')).status, 404);
  assert.equal((await browser(path, form, 'acct_bob')).status, 404);
  assert.equal((await browser(path, form, 'acct_alice', 'https://other.example')).status, 403);
  assert.equal(carrier.mock.callCount(), 0);
});

test('STOP wins over delayed START. A newer START permits a reply. Pausing or moving the line protects history', async (t) => {
  const { browser, receive, rows, db, carrier } = await setup(t);
  await receive('stop', ' stop ', { received_at: iso(3000), from: { phone_number: peer.slice(1), status: null } });
  await receive('old', 'START', { received_at: iso(2000) });
  assert.equal((await browser(path, form)).status, 403);
  assert.equal(carrier.mock.callCount(), 0);
  await receive('resume', 'START', { received_at: iso(4000) });
  assert.equal((await browser(path, form)).status, 303);
  await db.exec("UPDATE accounts SET zdr = 1 WHERE id = 'acct_alice'");
  await receive('paused', 'invisible');
  assert.equal((await browser()).status, 404);
  assert.equal((await browser(path, form)).status, 404);
  await db.exec("UPDATE accounts SET zdr = 0 WHERE id = 'acct_alice'");
  await receive('delayed', 'invisible', { received_at: iso(5000) });
  assert.equal((await rows()).length, 4);
  await db.exec("UPDATE numbers SET account_id = 'acct_bob' WHERE id = 'n1'");
  assert.equal((await rows()).length, 0);
  assert.equal(await db.prepare('SELECT 1 FROM sms_threads').first(), null);
  await db.exec("INSERT INTO sms_inboxes(id, number_id, profile_id, enabled_at) VALUES ('new', 'n1', 'p1', 5000)");
  await receive('retry', 'former owner', { received_at: iso(4500) });
  await receive('fresh', 'current owner', { received_at: iso(6000) });
  assert.deepEqual((await rows()).map((m) => m.provider_id), ['fresh']);
  await db.exec("UPDATE numbers SET shared = 1 WHERE id = 'n1'");
  await receive('shared', 'private');
  assert.equal((await rows()).length, 0);
});

test('a double submission makes one carrier request. An early delivery receipt survives later queued and sent events', async (t) => {
  const { browser, receipt, rows, carrier } = await setup(t);
  const nonce = /name="nonce" value="([a-z0-9]+)"/.exec(await (await browser()).text())![1];
  const fields = { ...form, nonce };
  carrier.mock.mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
    await receipt('delivered', { tags: JSON.parse(String(init?.body)).tags });
    return Response.json({ data: { id: 'out', to: [{ status: 'queued' }] } });
  });
  const [a, b] = await Promise.all([browser(path, fields), browser(path, fields)]);
  assert.equal(a.status, 303);
  assert.equal(b.status, 303);
  assert.equal(a.headers.get('location'), b.headers.get('location'));
  assert.equal((await browser(path, { ...fields, text: 'different' })).status, 409);
  assert.equal(carrier.mock.callCount(), 1);
  const [url, init] = carrier.mock.calls[0].arguments;
  assert.equal(url, 'https://api.telnyx.com/v2/messages');
  assert.equal(init!.method, 'POST');
  await receipt('sent');
  const saved = await rows();
  assert.equal(saved.length, 1);
  const [message] = saved;
  assert.equal(message.status, 'delivered');
  assert.equal(message.permission, TEXT_PERMISSION);
  assert.ok(!message.body_sealed.includes(form.text));
  assert.equal(new Headers(init!.headers).get('Idempotency-Key'), message.request_id);
  assert.deepEqual(JSON.parse(String(init!.body)), {
    from: number, to: peer, type: 'SMS', text: form.text, messaging_profile_id: 'p1', use_profile_webhooks: true, tags: [message.request_id],
  });
  assert.match(await (await browser(a.headers.get('location')!)).text(), /Please confirm my reservation\./);
});

test('invalid drafts and receive only senders never reach Telnyx. A timeout is reconciled without sending twice', async (t) => {
  const { browser, carrier, receipt, rows } = await setup(t);
  for (const invalid of [{ permission: '' }, { to: peer + 'ext' }, { to: number }, { to: '+442079460958' }, { nonce: '' }, { text: ' ' }, { text: 'x'.repeat(TEXT_LIMIT + 1) }]) {
    assert.equal((await browser(path, { ...form, ...invalid })).status, 400);
  }
  assert.equal((await browser('/account/texts?inbox=bob', form, 'acct_bob')).status, 403);
  assert.equal(carrier.mock.callCount(), 0);
  const warnings = t.mock.method(console, 'warn', () => {});
  carrier.mock.mockImplementationOnce(async () => { throw new Error(form.text); });
  await browser(path, form);
  await browser(path, form);
  carrier.mock.mockImplementationOnce(async () => new Response(form.text, { status: 422 }));
  await browser(path, { ...form, nonce: 'b'.repeat(32) });
  assert.equal(carrier.mock.callCount(), 2);
  assert.ok(!JSON.stringify(warnings.mock.calls.map((c) => c.arguments)).includes(form.text));
  const saved = await rows();
  assert.deepEqual(saved.map((m) => m.status), ['unconfirmed', 'failed']);
  const tags = [saved[0].request_id];
  await receipt('delivered', { tags, messaging_profile_id: 'p2' });
  assert.equal((await rows())[0].status, 'unconfirmed');
  await receipt('delivered', { tags });
  assert.equal((await rows())[0].status, 'delivered');
});

test('two distinct submissions racing for the last daily slot result in a single carrier request', async (t) => {
  const { browser, carrier, db } = await setup(t);
  for (let i = 1; i < DAILY_LIMIT; i++) {
    await db.prepare(`INSERT INTO sms_messages(inbox_id, peer, request_id, body_sealed, status, created_at, permission)
      VALUES ('alice', ?, ?, 'sealed', 'failed', ?, ?)`).bind('+120255501' + String(i).padStart(2, '0'), String(i), Date.now(), TEXT_PERMISSION).run();
  }
  const responses = await Promise.all([browser(path, form), browser(path, { ...form, nonce: 'b'.repeat(32) })]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [303, 429]);
  assert.equal(carrier.mock.callCount(), 1);
});

test('the recipient cap also applies to new submissions after an expired delivery', async (t) => {
  const { browser, carrier, receipt, rows, db } = await setup(t);
  await browser(path, form);
  await receipt('expired');
  assert.equal((await rows())[0].status, 'failed');
  for (let i = 1; i < RECIPIENT_LIMIT; i++) {
    await db.prepare(`INSERT INTO sms_messages(inbox_id, peer, request_id, body_sealed, status, created_at, permission)
      VALUES ('alice', ?, ?, 'sealed', 'delivered', ?, ?)`).bind(peer, String(i), Date.now(), TEXT_PERMISSION).run();
  }
  assert.equal((await browser(path, { ...form, nonce: 'b'.repeat(32) })).status, 429);
  assert.equal(carrier.mock.callCount(), 1);
});

test('a carrier operation still in progress can be settled by a later receipt', async (t) => {
  const { browser, carrier, rows, receipt } = await setup(t);
  carrier.mock.mockImplementationOnce(async () => new Response(null, { status: 409 }));
  await browser(path, form);
  const [pending] = await rows();
  assert.equal(pending.status, 'unconfirmed');
  await receipt('delivered', { tags: [pending.request_id] });
  assert.equal((await rows())[0].status, 'delivered');
});
