import assert from 'node:assert/strict';
import test from 'node:test';
import { textEvent } from '../src/server/services/texts';
import { webhookAccess } from '../src/server/services/webhook-access';
import { origin, setup, signedIn } from './mcp-client';

// The same signed in MCP client and REST account key, with a separate grant per inbox.
async function texting() {
  const client = await setup();
  await client.db.exec(`
    INSERT INTO numbers(id,account_id,phone_number,country,number_type,monthly_cents,status,created_at) VALUES
      ('n1','acct_alice','+14155550123','US','local',100,'active',0),
      ('n2','acct_alice','+14155550124','US','local',100,'active',0);
    INSERT INTO sms_inboxes(id,number_id,profile_id,enabled_at,sending) VALUES
      ('one','n1','p1',0,1), ('two','n2','p2',0,0);`);
  const api = (query: string, input?: object, key = client.key) => client.request('/api/texts' + query, {
    method: input ? 'POST' : 'GET', body: input ? JSON.stringify(input) : undefined,
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'idempotency-key': 'request-1' },
  });
  return { ...client, api };
}
const sms = { inbox_id: 'one', to: '+12025550111', text: 'Please confirm our reservation.' };
// The business texted the line first, so it may reply.
const hello = (env: Env) => textEvent(env, { event_type: 'message.received', occurred_at: new Date(500).toISOString(), payload: {
  id: 'hello', messaging_profile_id: 'p1', type: 'SMS', direction: 'inbound', text: 'Your table is ready.',
  from: { phone_number: sms.to }, to: [{ phone_number: '+14155550123' }],
} });
const send = { ...sms, idempotency_key: 'request-1' };

test('REST and MCP share a single SMS submission, delivery status and a cursor for delayed replies', async (t) => {
  const { api, rpc, env, key, bob } = await texting();
  const carrier = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { id: 'out', to: [{ status: 'queued' }] } }));
  const inventory = (await rpc(key)).tools.filter((tool: { name: string }) => tool.name.includes('text'));
  assert.equal(inventory.length, 3);
  const action = inventory.find((tool: { name: string }) => tool.name === 'call4me_send_text');
  assert.equal(action.annotations.openWorldHint, true);
  assert.equal(action.annotations.destructiveHint, true);
  for (const path of ['/claude/mcp', '/chatgpt/mcp']) assert.doesNotMatch(JSON.stringify(await rpc(key, undefined, {}, path)), /call4me_send_text/);
  const inboxes = await (await api('/inboxes')).json();
  assert.deepEqual(inboxes, (await rpc(key, 'list_text_inboxes')).structuredContent);
  assert.deepEqual(inboxes.inboxes.map((i: { can_send: boolean }) => i.can_send), [true, false]);
  assert.equal((await api('/inboxes', undefined, '')).status, 401);
  assert.equal((await api('', sms, bob)).status, 404);
  assert.equal((await api('', { ...sms, from: '+14155550124' })).status, 400);
  assert.match((await rpc(key, 'send_text', send)).content[0].text, /replies only/);
  assert.equal((await rpc(key, 'send_text', { ...send, inbox_id: 'two' })).isError, true);
  assert.equal(carrier.mock.callCount(), 0);
  await hello(env);
  const created = await api('', sms);
  assert.equal(created.status, 201);
  const message = await created.json();
  assert.equal(message.from, '+14155550123');
  assert.equal(message.status, 'queued');
  assert.deepEqual((await rpc(key, 'send_text', send)).structuredContent, message);
  assert.equal((await api('', sms)).headers.get('Idempotent-Replayed'), 'true');
  assert.equal((await api('', { ...sms, to: '+12025550112' })).status, 409);
  assert.equal(carrier.mock.callCount(), 1);
  const occurred_at = new Date(1000).toISOString();
  const payload = { messaging_profile_id: 'p1', type: 'SMS', from: { phone_number: message.from }, to: [{ phone_number: sms.to, status: 'delivered' }] };
  await textEvent(env, { event_type: 'message.finalized', occurred_at, payload: { ...payload, id: 'out', direction: 'outbound' } });
  const status = await rpc(key, 'list_texts', { inbox_id: 'one', message_id: message.id });
  assert.equal(status.structuredContent.messages[0].status, 'delivered');
  for (const text of ['confirmed', 'at noon']) {
    await textEvent(env, { event_type: 'message.received', occurred_at, payload: {
      ...payload, id: text, direction: 'inbound', from: { phone_number: sms.to }, to: [payload.from], text,
    } });
  }
  const first = await api('?inbox_id=one&limit=1&after=' + message.id);
  assert.match(first.headers.get('cache-control')!, /no-store/);
  const page = await first.json();
  assert.equal(page.messages[0].text, 'confirmed');
  assert.equal(page.has_more, true);
  const replies = await rpc(key, 'list_texts', { inbox_id: 'one', thread_id: message.thread_id, after: page.messages[0].id });
  assert.equal(replies.structuredContent.messages[0].text, 'at noon');
  assert.equal(replies.structuredContent.has_more, false);
  assert.equal((await api('?inbox_id=one&before=' + page.messages[0].id).then(r => r.json())).messages[0].id, message.id);
  assert.equal((await api('?inbox_id=two&after=' + message.id)).status, 404);
  assert.equal((await rpc(bob, 'list_texts', { inbox_id: 'one' })).isError, true);
});

test('a text grant is specific to the OAuth app, inbox and action, and revokes immediately', async (t) => {
  const { db, request, rpc, api, env } = await texting();
  const { connect, cookie, settings } = await signedIn(t, request);
  const { token, client_id } = await connect();
  const other = await connect();
  const directory = await connect(origin + '/claude/mcp');
  const carrier = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { id: 'out' } }));
  const client = (await webhookAccess(db, 'acct_alice', origin).apps()).find((app) => app.clientId === client_id)!;
  const grant = (action: string, from = origin) => request('/account/texts?inbox=one', {
    method: 'POST', headers: { cookie, origin: from }, body: new URLSearchParams({ action, id: client.id }),
  });
  const list = (auth = token, inbox_id = 'one') => rpc(auth, 'list_texts', { inbox_id });
  const html = await (await request('/account/texts', { headers: { cookie } })).text();
  assert.ok(html.includes(client_id));
  assert.ok(!html.includes(directory.client_id));
  assert.equal((await settings('allow', client.id)).status, 303);
  assert.match((await list()).content[0].text, /account\/texts\?inbox=one#mcp/);
  assert.equal((await grant('read', 'https://other.example')).status, 403);
  assert.equal((await grant('read')).status, 303);
  assert.deepEqual((await list()).structuredContent.messages, []);
  assert.equal((await list(other.token)).isError, true);
  assert.equal((await list(token, 'two')).isError, true);
  assert.equal((await api('/inboxes', undefined, token)).status, 401);
  assert.equal((await rpc(token, 'send_text', send)).isError, true);
  assert.equal(carrier.mock.callCount(), 0);
  assert.equal((await grant('send')).status, 303);
  await hello(env);
  assert.equal((await rpc(token, 'send_text', send)).structuredContent.status, 'queued');
  assert.equal((await grant('revoke')).status, 303);
  assert.equal((await list()).isError, true);
  assert.equal((await rpc(token, 'send_text', send)).isError, true);
  assert.equal(carrier.mock.callCount(), 1);
  await grant('read');
  await db.prepare('DELETE FROM oauthConsent WHERE id = ?').bind(client.id).run();
  assert.equal(await db.prepare('SELECT 1 FROM sms_mcp_grants').first(), null);
  assert.equal((await list()).isError, true);
});
