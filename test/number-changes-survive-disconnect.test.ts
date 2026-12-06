import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { beforeEach } from 'node:test';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { AppEnv } from '../src/server/lib/context';
import { accounts, type Account } from '../src/server/services/accounts';
import type { NumberRow } from '../src/server/services/numbers';
import { d1 } from './sqlite-d1';
import { installEdgeCache } from './edge-cache';

// The MCP server imports the voice session, whose base class only exists on Workers.
const workerModule = `export class DurableObject {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: `data:text/javascript,${encodeURIComponent(workerModule)}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { pub } = await import('../src/server/routes/public');
const { createCall4meServer } = await import('../src/server/mcp/server');

installEdgeCache();

/**
 * Dec 6, 1:08 PM PT: an account's "get a new number" request was dropped by its browser 2s in
 * (outcome "canceled"). A Worker stops whatever a request was awaiting once its client goes away,
 * so the swap had given the old free number back to the carrier and never bought the new one: the
 * account was left with no free number, and its owner bought two. Every number change is several
 * steps against the carrier and our database, and only work handed to ctx.waitUntil outlives the
 * client. Here the carrier holds one step until the test lets it go, the way it is mid-flight when
 * a client disconnects, and what the request handed to waitUntil must finish the change.
 */

const OLD = '+16015550143';
const NEW = '+16015550188';
const alice = { id: 'acct_alice', email: 'alice@example.com' } as Account;

let env: Env;
let kept: Promise<unknown>[];
let deleted: string[];
/** The carrier step the test holds: the number search, a number order, or giving a number back. */
let held: 'search' | 'order' | 'delete' | null;
let letGo: () => void;
let reached: boolean;

const ctx = () => ({ waitUntil: (work: Promise<unknown>) => void kept.push(work), passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

/** Hold the carrier at `step` until letGo(). */
function hold(step: NonNullable<typeof held>): void {
  held = step;
  reached = false;
}
async function at(step: NonNullable<typeof held>): Promise<void> {
  if (held !== step) return;
  reached = true;
  await new Promise<void>((resolve) => (letGo = resolve));
}
/** Wait for the held step to be reached: the moment a client giving up cuts the request off. */
async function stuck(): Promise<void> {
  for (let i = 0; !reached; i++) {
    if (i > 1000) throw new Error(`the carrier never reached ${held}`);
    await new Promise((r) => setImmediate(r));
  }
}

const json = (status: number, body: unknown) => Response.json(body, { status });

beforeEach(async () => {
  env = { DB: d1(), TELNYX_API_KEY: 'test', TELNYX_CONNECTION_ID: 'conn', BETTER_AUTH_SECRET: 'test', CANONICAL_HOST: 'call4.me', PRICE_PER_MINUTE_CENTS: '25' } as unknown as Env;
  kept = [];
  deleted = [];
  held = null;
  await accounts(env.DB).post(alice.id, 1500, 'adjustment', 'seed', 'credits');
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname.replace(/^\/v2/, ''));
    const method = init?.method ?? 'GET';
    if (method === 'GET' && path === '/available_phone_numbers') {
      await at('search');
      const sale = url.searchParams.get('filter[national_destination_code]') === '601' ? NEW : '+12025550142';
      return json(200, { data: [{ phone_number: sale, cost_information: { upfront_cost: '0.50000', monthly_cost: '0.50000', currency: 'USD' } }] });
    }
    if (method === 'POST' && path === '/number_orders') {
      await at('order');
      return json(200, { data: { id: 'ord1', status: 'success' } });
    }
    if (method === 'GET' && path === '/phone_numbers') return json(200, { data: [{ id: `carrier:${url.searchParams.get('filter[phone_number]')}`, phone_number: url.searchParams.get('filter[phone_number]') }] });
    if (method === 'DELETE' && path.startsWith('/phone_numbers/')) {
      await at('delete');
      deleted.push(path.slice('/phone_numbers/'.length));
      return json(200, { data: {} });
    }
    if (method === 'PATCH' && path.startsWith('/phone_numbers/')) return json(200, { data: {} });
    throw new Error(`unexpected carrier request ${method} ${path}`);
  }) as typeof fetch;
});

const addNumber = (phone: string, included: number) =>
  env.DB.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at) VALUES (?, 'acct_alice', ?, 'US', 'local', ?, ?, ?, 'active', ?)`)
    .bind(`num_${phone}`, phone, included, included ? 0 : 50, included ? null : Date.now() + 10 * 86_400_000, Date.now() - 20 * 86_400_000)
    .run();
const row = (phone: string) => env.DB.prepare('SELECT * FROM numbers WHERE phone_number = ? ORDER BY created_at DESC').bind(phone).first<NumberRow>();

/** The account page's forms, as a signed-in browser posts them. */
function page(path: string, body: string): Promise<Response> {
  const app = new Hono<AppEnv>();
  app.use('*', contextStorage());
  app.use('*', async (c, next) => {
    c.set('account', alice);
    await next();
  });
  app.route('/', pub);
  return Promise.resolve(app.request(`https://call4.me${path}`, { method: 'POST', headers: { origin: 'https://call4.me', 'content-type': 'application/x-www-form-urlencoded' }, body }, env, ctx()));
}

/** An agent's MCP tool call. */
async function tool(name: string, args: Record<string, unknown>): Promise<Response> {
  const handler = createMcpHandler(() => createCall4meServer({ env, ctx: ctx(), origin: 'https://call4.me', account: alice, stripe: () => { throw new Error('no stripe in tests'); } }), { legacy: 'stateless' });
  return handler.fetch(
    new Request('https://call4.me/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
}

test('a free-number swap cut off after the old number went back still ends with a new free number', async () => {
  await addNumber(OLD, 1);
  hold('search');
  const request = page('/account/numbers/release', `number=${encodeURIComponent(OLD)}`);
  await stuck();
  // The old number is already back with the carrier: this is where the browser gave up on Dec 6.
  assert.deepEqual(deleted, [`carrier:${OLD}`]);
  assert.equal(kept.length, 1, 'the swap is handed to waitUntil');
  letGo();
  await Promise.all(kept);
  const free = await env.DB.prepare(`SELECT phone_number FROM numbers WHERE account_id = 'acct_alice' AND included = 1 AND status = 'active'`).all<{ phone_number: string }>();
  assert.deepEqual(free.results.map((r) => r.phone_number), [NEW]);
  assert.equal((await request).status, 303);
});

test('a purchase cut off after the charge still orders the number it charged for', async () => {
  hold('order');
  const request = page('/account/numbers', 'country=US');
  await stuck();
  assert.equal(await accounts(env.DB).balanceCents(alice.id), 1400, 'charged before the order goes out');
  assert.equal(kept.length, 1, 'the purchase is handed to waitUntil');
  letGo();
  await Promise.all(kept);
  assert.equal((await row('+12025550142'))!.status, 'active');
  assert.equal((await request).status, 303);
});

test("an agent's release cut off while the carrier takes the number back still stops its charges", async () => {
  await addNumber('+12025550143', 0);
  hold('delete');
  const call = tool('call4me_release_number', { number: '+12025550143' });
  await stuck();
  assert.equal(kept.length, 1, 'the release is handed to waitUntil');
  letGo();
  await Promise.all(kept);
  assert.equal((await row('+12025550143'))!.status, 'released');
  await call;
});
