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

const addNumber = (id: string, account: string, phone: string, opts: { included?: number; shared?: number; created?: number } = {}) =>
  env.DB.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at, shared) VALUES (?, ?, ?, 'US', 'local', ?, ?, ?, 'active', ?, ?)`)
    .bind(id, account, phone, opts.included ?? 1, opts.included === 0 ? 100 : 0, opts.included === 0 ? idleAt + 10 * DAY : null, opts.created ?? bought, opts.shared ?? 0)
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

test('a free number younger than the idle period stays, and bought or shared numbers are never swept', async () => {
  await addNumber('num_new', 'acct_alice', '+12025550142', { created: idleAt - DAY });
  await addNumber('num_bought', 'acct_bob', '+12025550143', { included: 0 });
  await addNumber('num_shared', 'acct_bob', '+12025550144', { included: 0, shared: 1 });
  assert.deepEqual(await numbers(env).releaseIdle(idleAt), { released: 0, failed: 0 });
  assert.deepEqual(deleted, []);
});
