import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import type { Account } from '../src/server/services/accounts';
import { numbers, type NumberRow } from '../src/server/services/numbers';
import { IDLE_FREE_NUMBER_DAYS } from '../src/server/lib/number-schema';
import { d1 } from './sqlite-d1';

const DAY = 86_400_000;
const bought = Date.parse('2026-10-01T12:00:00Z');
const idleAt = bought + IDLE_FREE_NUMBER_DAYS * DAY;
let env: Env;
let deleted: string[];
let carrierDown: boolean;

const status = async (id: string) => (await env.DB.prepare('SELECT status FROM numbers WHERE id = ?').bind(id).first<NumberRow>())!.status;
const addNumber = (id: string, account: string, phone: string, opts: { included?: number; shared?: number; created?: number } = {}) =>
  env.DB.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at, shared) VALUES (?, ?, ?, 'US', 'local', ?, ?, ?, 'active', ?, ?)`)
    .bind(id, account, phone, opts.included ?? 1, opts.included === 0 ? 100 : 0, opts.included === 0 ? idleAt + 10 * DAY : null, opts.created ?? bought, opts.shared ?? 0)
    .run();
const addCall = (id: string, account: string, at: number, direction = 'outbound') =>
  env.DB.prepare(`INSERT INTO calls (id, account_id, direction, to_number, business, goal, brief, status, hold_cents, created_at) VALUES (?, ?, ?, '+14155550123', 'Rosa', 'hours', '{}', 'completed', 0, ?)`)
    .bind(id, account, direction, at)
    .run();

beforeEach(async () => {
  env = { DB: d1(), TELNYX_API_KEY: 'test', CANONICAL_HOST: 'call4.me', BETTER_AUTH_SECRET: 'test' } as Env;
  deleted = [];
  carrierDown = false;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/available_phone_numbers')) return Response.json({ data: [{ phone_number: '+12025550199', cost_information: { upfront_cost: '1', monthly_cost: '1', currency: 'USD' } }] });
    if (url.pathname.endsWith('/number_orders')) return Response.json({ data: { id: 'ord1', status: 'success' } });
    if (init?.method === 'DELETE') {
      if (carrierDown) return Response.json({ errors: [{ detail: 'down' }] }, { status: 503 });
      deleted.push(decodeURIComponent(url.pathname.split('/').pop()!));
      return Response.json({ data: {} });
    }
    const phone = url.searchParams.get('filter[phone_number]')!;
    return Response.json({ data: [{ id: `carrier:${phone}`, phone_number: phone }] });
  }) as typeof fetch;
});

test(`a free number goes back once its account has gone ${IDLE_FREE_NUMBER_DAYS} days without a call in or out`, async () => {
  await addNumber('num_alice', 'acct_alice', '+12025550142');
  await addCall('call_old', 'acct_alice', bought);
  assert.deepEqual(await numbers(env).releaseIdle(idleAt - 1), { released: 0, failed: 0 });
  assert.deepEqual(await numbers(env).releaseIdle(idleAt), { released: 1, failed: 0 });
  assert.deepEqual(deleted, ['carrier:+12025550142']);
  assert.equal(await status('num_alice'), 'released');
  // Released once: the next sweep has nothing to do.
  assert.deepEqual(await numbers(env).releaseIdle(idleAt + DAY), { released: 0, failed: 0 });
});

test('a recent call, in or out, keeps the free number', async () => {
  await addNumber('num_alice', 'acct_alice', '+12025550142');
  await addNumber('num_bob', 'acct_bob', '+12025550143');
  await addCall('call_alice', 'acct_alice', idleAt - DAY);
  await addCall('call_bob', 'acct_bob', idleAt - DAY, 'inbound');
  assert.deepEqual(await numbers(env).releaseIdle(idleAt), { released: 0, failed: 0 });
  assert.deepEqual(deleted, []);
});

test('a call still scheduled keeps the free number', async () => {
  await addNumber('num_alice', 'acct_alice', '+12025550142');
  await env.DB.prepare(`INSERT INTO scheduled_calls (id, account_id, call_at, to_number, business, goal, input, surface, status, created_at) VALUES ('sched', 'acct_alice', ?, '+14155550123', 'Rosa', 'Ask their hours', '{}', 'mcp', 'pending', ?)`)
    .bind(idleAt + 5 * DAY, bought)
    .run();
  assert.deepEqual(await numbers(env).releaseIdle(idleAt), { released: 0, failed: 0 });
  await env.DB.prepare(`UPDATE scheduled_calls SET status = 'canceled' WHERE id = 'sched'`).run();
  assert.deepEqual(await numbers(env).releaseIdle(idleAt), { released: 1, failed: 0 });
});

test('a free number younger than the idle period stays, and bought or shared numbers are never swept', async () => {
  await addNumber('num_new', 'acct_alice', '+12025550142', { created: idleAt - DAY });
  await addNumber('num_bought', 'acct_bob', '+12025550143', { included: 0 });
  await addNumber('num_shared', 'acct_bob', '+12025550144', { included: 0, shared: 1 });
  assert.deepEqual(await numbers(env).releaseIdle(idleAt), { released: 0, failed: 0 });
  assert.deepEqual(deleted, []);
});

test('a carrier failure keeps the number active and is retried on the next sweep', async () => {
  await addNumber('num_alice', 'acct_alice', '+12025550142');
  carrierDown = true;
  assert.deepEqual(await numbers(env).releaseIdle(idleAt), { released: 0, failed: 1 });
  assert.equal(await status('num_alice'), 'active');
  carrierDown = false;
  assert.deepEqual(await numbers(env).releaseIdle(idleAt + 15 * 60_000), { released: 1, failed: 0 });
  assert.equal(await status('num_alice'), 'released');
});

test('an account whose free number went back gets a new one on its next call', async () => {
  await addNumber('num_alice', 'acct_alice', '+12025550142');
  await numbers(env).releaseIdle(idleAt);
  const alice = { id: 'acct_alice', email: 'alice@example.com' } as Account;
  assert.equal(await numbers(env).ensureIncluded(alice, '+12125550100'), '+12025550199');
  const held = await env.DB.prepare(`SELECT phone_number FROM numbers WHERE account_id = 'acct_alice' AND included = 1 AND status = 'active'`).all<{ phone_number: string }>();
  assert.deepEqual(held.results.map((r) => r.phone_number), ['+12025550199']);
});
