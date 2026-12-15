import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { Hono } from 'hono';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { AppEnv } from '../src/server/lib/context';
import { sha256Hex } from '../src/server/lib/keys';
import type { Account } from '../src/server/services/accounts';
import { d1 } from './sqlite-d1';
import { executionCtx } from './edge-cache';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      const module = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }';
      return { url: `data:text/javascript,${encodeURIComponent(module)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { callRoutes } = await import('../src/server/routes/calls');
const { createCall4meServer } = await import('../src/server/mcp/server');

/**
 * Nov 28, 2026: an agent reading back its account's 120 calls asked GET /api/calls for more than
 * 50, the most one list returns, and had no way to reach the older ones. Calls page back with
 * before=next_before. 120 calls here, two of them placed in the same millisecond.
 */
const KEY = `cb_live_${'b'.repeat(32)}`;
const db = d1();
await db.prepare(`UPDATE accounts SET key_hash = ? WHERE id = 'acct_alice'`).bind(await sha256Hex(KEY)).run();
const ids: string[] = [];
for (let i = 0; i < 120; i++) {
  const id = `call_page${String(i).padStart(3, '0')}`;
  ids.push(id);
  const at = 1_790_000_000_000 + (i === 61 ? 60 : i) * 1000;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at) VALUES (?, 'acct_alice', '+14155550100', 'Store', 'Ask', '{}', 'completed', ?)`).bind(id, at).run();
}
await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at) VALUES ('call_bob1', 'acct_bob', '+14155550100', 'Store', 'Ask', '{}', 'completed', 1790000030000)`).run();
const newestFirst = [...ids].sort((a, b) => {
  const at = (id: string) => { const i = Number(id.slice(9)); return (i === 61 ? 60 : i) * 1000; };
  return at(b) - at(a) || (a < b ? 1 : -1);
});

const app = new Hono<AppEnv>();
app.route('/', callRoutes);
const get = (path: string) => app.request(`https://call4.me${path}`, { headers: { authorization: `Bearer ${KEY}` } }, { DB: db } as Env);

test('the REST list pages back through every call once, in order, until next_before is null', async () => {
  const seen: string[] = [];
  let before: string | null = null;
  let pages = 0;
  do {
    const res = await get(`/api/calls?limit=50${before ? `&before=${before}` : ''}`);
    assert.equal(res.status, 200);
    const page = (await res.json()) as { calls: { id: string }[]; next_before: string | null };
    seen.push(...page.calls.map((c) => c.id));
    before = page.next_before;
    pages++;
  } while (before && pages < 10);
  assert.equal(pages, 3);
  assert.deepEqual(seen, newestFirst);
});

test('a page that ends exactly on the oldest call says there are no more', async () => {
  const page = (await (await get(`/api/calls?limit=20&before=${newestFirst[99]}`)).json()) as { calls: { id: string }[]; next_before: string | null };
  assert.deepEqual(page.calls.map((c) => c.id), newestFirst.slice(100));
  assert.equal(page.next_before, null);
});

test("before has to be one of the account's own calls", async () => {
  for (const id of ['call_bob1', 'call_nope']) {
    const res = await get(`/api/calls?before=${id}`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'no such call' });
  }
  // No calls, or not a number of them, is still refused.
  for (const limit of ['0', 'ten']) assert.equal((await get(`/api/calls?limit=${limit}`)).status, 400);
});

test('call4me_list_calls pages the same way and says how to see older calls', async () => {
  const account = (await db.prepare(`SELECT * FROM accounts WHERE id = 'acct_alice'`).first()) as Account;
  const rpc = async (args: Record<string, unknown>) => {
    const handler = createMcpHandler(() => createCall4meServer({ ctx: executionCtx, env: { DB: db, PRICE_PER_MINUTE_CENTS: '25' } as unknown as Env, surface: 'agents', origin: 'https://call4.me', account, stripe: () => { throw new Error('no stripe'); } }), { legacy: 'stateless' });
    const res = await handler.fetch(new Request('https://call4.me/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'call4me_list_calls', arguments: args } }) }));
    const text = await res.text();
    const json = text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: '))!.slice(6);
    return (JSON.parse(json) as { result: { content: { text: string }[]; structuredContent: { calls: { id: string }[]; next_before: string | null } } }).result;
  };
  const first = await rpc({ limit: 50 });
  assert.equal(first.structuredContent.next_before, newestFirst[49]);
  assert.match(first.content[0].text, new RegExp(`older calls: list again with before "${newestFirst[49]}"`));
  const last = await rpc({ limit: 50, before: newestFirst[99] });
  assert.deepEqual(last.structuredContent.calls.map((c) => c.id), newestFirst.slice(100));
  assert.equal(last.structuredContent.next_before, null);
  assert.doesNotMatch(last.content[0].text, /older calls/);
});

test('the REST list returns as many calls as asked for, past the old 50', async () => {
  // Soma Insurance's agent asked for more than 50 three times (Nov 27-28, 2026) and was refused each time.
  const res = await get('/api/calls?limit=200');
  assert.equal(res.status, 200);
  const page = (await res.json()) as { calls: { id: string }[]; next_before: string | null };
  assert.deepEqual(page.calls.map((c) => c.id), newestFirst);
  assert.equal(page.next_before, null);
});

test('a wait_seconds that is not a number is refused with the parameter named', async () => {
  // Dec 15, 2026: an agent's own tooling sent wait_seconds=--full, and the 400 said only "expected
  // number, received NaN", naming no parameter.
  const res = await get(`/api/calls/${ids[0]}?wait_seconds=--full`);
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /→ at wait_seconds/);
  assert.equal((await get(`/api/calls/${ids[0]}?wait_seconds=0`)).status, 200);
});
