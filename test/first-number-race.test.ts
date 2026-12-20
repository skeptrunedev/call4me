import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Account } from '../src/server/services/accounts';
import { numbers } from '../src/server/services/numbers';
import { d1 } from './sqlite-d1';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const alice = { id: 'acct_alice', email: 'alice@example.com' } as Account;

/** A carrier whose number orders come back `order()` and stay that way until changed. */
function carrier(order: () => string) {
  const c = { orders: 0, status: order, held: [] as { phone_number: string; status: string; connection_id: string }[] };
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (path.endsWith('/available_phone_numbers')) return json(200, { data: [{ phone_number: `+1914555010${c.orders}`, cost_information: { upfront_cost: '1', monthly_cost: '1', currency: 'USD' } }] });
    if (path.endsWith('/number_orders') && init?.method === 'POST') {
      c.orders++;
      return json(200, { data: { id: `ord${c.orders}`, status: c.status() } });
    }
    if (/\/number_orders\/ord\d+$/.test(path)) return json(200, { data: { status: c.status() } });
    if (path.endsWith('/phone_numbers') && init?.method !== 'DELETE') return json(200, { data: c.held.filter((n) => n.phone_number === url.searchParams.get('filter[phone_number]')).map((n) => ({ id: n.phone_number, ...n })) });
    if (path.includes('/phone_numbers/') && init?.method === 'DELETE') return json(200, {});
    return json(404, {});
  }) as typeof fetch;
  return c;
}

const env = (db: D1Database) => ({ DB: db, TELNYX_API_KEY: 'test', TELNYX_CONNECTION_ID: 'conn' }) as unknown as Env;

test('first calls placed at once order one free number and all call from it', async () => {
  // Tom's agent placed five first calls at once: each ordered a number, and four came back 429.
  const db = d1();
  const c = carrier(() => 'success');
  const placed = await Promise.all(Array.from({ length: 5 }, () => numbers(env(db)).ensureIncluded(alice, '+12125550100')));
  assert.equal(c.orders, 1);
  assert.deepEqual(new Set(placed), new Set(['+19145550100']));
});
