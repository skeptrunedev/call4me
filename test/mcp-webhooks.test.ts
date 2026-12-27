import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { eventNames } from '../src/server/lib/webhook-schema';
import { callWebhooks, signingSecret } from '../src/server/services/call-webhooks';
import { webhookAccess } from '../src/server/services/webhook-access';
import { origin, setup, signedIn } from './mcp-client';

const url = 'https://hooks.example.com/private-path?token=hidden';
const events = ['call.question', 'call.outcome_ready'];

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
