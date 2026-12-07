import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import type { Account } from '../src/server/services/accounts';
import { NumberError, numbers, type NumberRow } from '../src/server/services/numbers';
import { FREE_NUMBER_SWAP_DAYS } from '../src/server/lib/number-schema';
import { d1 } from './sqlite-d1';

// Chandler's free number showed up as "Spam Risk" to the businesses he called (Dec 1), and the only
// way to a new one was asking us. Releasing the free number now trades it for a new one.

const DAY = 86_400_000;
const OLD = '+16015550143';
const NEW = '+16015550188';
const alice = { id: 'acct_alice', email: 'alice@example.com' } as Account;
let env: Env;
let deleted: string[];
let searches: URLSearchParams[];
let carrierDown: boolean;
let forSale: string[];

const row = async (phone: string) => env.DB.prepare('SELECT * FROM numbers WHERE phone_number = ? ORDER BY created_at DESC').bind(phone).first<NumberRow>();
const addNumber = (id: string, phone: string, opts: { included?: number; shared?: number } = {}) =>
  env.DB.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at, shared) VALUES (?, 'acct_alice', ?, 'US', 'local', ?, ?, ?, 'active', ?, ?)`)
    .bind(id, phone, opts.included ?? 1, opts.included === 0 ? 100 : 0, opts.included === 0 ? Date.now() + 10 * DAY : null, Date.now() - 20 * DAY, opts.shared ?? 0)
    .run();
const rejected = (status: number, pattern: RegExp) => (err: unknown) => err instanceof NumberError && err.status === status && pattern.test(err.message);

beforeEach(async () => {
  env = { DB: d1(), TELNYX_API_KEY: 'test', CANONICAL_HOST: 'call4.me', BETTER_AUTH_SECRET: 'test' } as Env;
  deleted = [];
  searches = [];
  carrierDown = false;
  // The number just given back is listed for sale again first, as the carrier may.
  forSale = [OLD, NEW];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/available_phone_numbers')) {
      searches.push(url.searchParams);
      const limit = Number(url.searchParams.get('filter[limit]'));
      return Response.json({ data: forSale.slice(0, limit).map((phone_number) => ({ phone_number, cost_information: { upfront_cost: '1', monthly_cost: '1', currency: 'USD' } })) });
    }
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

test('releasing the free number swaps it for a new one in the same area code, never the same number', async () => {
  await addNumber('num_free', OLD);
  const released = await numbers(env).release(alice, OLD);
  assert.equal(released.e164, OLD);
  assert.equal(released.replaced_by?.e164, NEW);
  assert.equal(released.replaced_by?.included, true);
  assert.deepEqual(deleted, [`carrier:${OLD}`]);
  assert.equal(searches[0]!.get('filter[national_destination_code]'), '601');
  const old = await row(OLD);
  assert.equal(old!.status, 'released');
  assert.ok(old!.swapped_at);
  const held = await env.DB.prepare(`SELECT phone_number FROM numbers WHERE account_id = 'acct_alice' AND included = 1 AND status = 'active'`).all<{ phone_number: string }>();
  assert.deepEqual(held.results.map((r) => r.phone_number), [NEW]);
});

test(`the free number swaps once every ${FREE_NUMBER_SWAP_DAYS} days`, async () => {
  await addNumber('num_free', OLD);
  const at = Date.now();
  await numbers(env).swapIncluded(alice, { at });
  forSale = ['+16015550199'];
  await assert.rejects(numbers(env).swapIncluded(alice, { at: at + (FREE_NUMBER_SWAP_DAYS - 1) * DAY }), rejected(429, /swapped again from/));
  assert.equal((await row(NEW))!.status, 'active');
  const again = await numbers(env).swapIncluded(alice, { at: at + FREE_NUMBER_SWAP_DAYS * DAY });
  assert.equal(again.e164, NEW);
  assert.equal(again.replaced_by?.e164, '+16015550199');
});

test('a swap we make for them does not wait out the days since their last one', async () => {
  await addNumber('num_free', OLD);
  const at = Date.now();
  await numbers(env).swapIncluded(alice, { at });
  forSale = ['+16015550199'];
  const again = await numbers(env).swapIncluded(alice, { at: at + DAY, anyTime: true });
  assert.equal(again.e164, NEW);
  assert.equal(again.replaced_by?.e164, '+16015550199');
  assert.equal(searches.at(-1)!.get('filter[national_destination_code]'), '601');
  assert.deepEqual(deleted, [`carrier:${OLD}`, `carrier:${NEW}`]);
});

test('a call in progress keeps its number: no swap until it ends', async () => {
  await addNumber('num_free', OLD);
  await env.DB.prepare(`INSERT INTO calls (id, account_id, direction, to_number, business, goal, brief, status, hold_cents, created_at) VALUES ('call_live', 'acct_alice', 'outbound', '+14155550123', 'Rosa', 'hours', '{}', 'in_progress', 0, ?)`)
    .bind(Date.now())
    .run();
  await assert.rejects(numbers(env).release(alice, OLD), rejected(409, /in progress/));
  assert.deepEqual(deleted, []);
  assert.equal((await row(OLD))!.status, 'active');
});

test('a carrier that does not answer leaves the free number as it was', async () => {
  await addNumber('num_free', OLD);
  carrierDown = true;
  await assert.rejects(numbers(env).release(alice, OLD), rejected(502, /carrier/));
  const old = await row(OLD);
  assert.equal(old!.status, 'active');
  assert.equal(old!.swapped_at ?? null, null);
});

test('with no number for sale, the swap still lets the old one go and the next call gets a new one', async () => {
  await addNumber('num_free', OLD);
  forSale = [];
  const released = await numbers(env).release(alice, OLD);
  assert.equal(released.replaced_by, null);
  assert.equal((await row(OLD))!.status, 'released');
  forSale = [NEW];
  assert.equal(await numbers(env).ensureIncluded(alice, '+16015550100'), NEW);
});

test('a bought number is released as before, and a shared free number is never swapped', async () => {
  await addNumber('num_bought', '+12025550143', { included: 0 });
  const released = await numbers(env).release(alice, '+12025550143');
  assert.equal(released.replaced_by, undefined);
  assert.deepEqual(deleted, ['carrier:+12025550143']);
  await addNumber('num_shared', OLD, { shared: 1 });
  await assert.rejects(numbers(env).release(alice, OLD), rejected(409, /shared/));
});

test('the account page offers a new number for the free one and release for a bought one', async () => {
  const { AccountPage } = await import('../src/server/views/account');
  const { numberView } = await import('../src/server/services/numbers');
  const { jsx } = await import('hono/jsx');
  const at = Date.now();
  const number = (phone: string, included: number) =>
    numberView({ id: phone, account_id: 'acct_alice', phone_number: phone, country: 'US', number_type: 'local', included, monthly_cents: included ? 0 : 115, paid_through: included ? null : at + 10 * DAY, status: 'active', created_at: at, released_at: null, order_id: null, shared: 0 }, at);
  const usage = { days: 30, timezone: 'UTC', calls: 0, calls_spent: '$0.00', calls_spent_cents: 0, talk_minutes: 0, hold_minutes: 0, numbers_spent: '$0.00', credits_added: '$0.00', balance: '$5.00', by_day: [], by_business: [] };
  const html = String(
    await jsx(AccountPage, {
      account: { ...alice, found_via: 'search' } as Account,
      balanceCents: 500, pricePerMinuteCents: 25, zdrPricePerMinuteCents: 30,
      numbers: [number(OLD, 1), number('+12025550143', 0)], pendingNumbers: [], ownNumbers: [], offers: [], reload: null, calls: [],
      apiKey: 'cb_live_test', agentPrompt: 'prompt', installPrompt: 'prompt', profile: {}, usage, heldCents: 0,
      numberError: 'the free number was swapped on 2026-12-01; it can be swapped again from 2026-12-31',
    } as never).toString(),
  );
  const rows = html.slice(html.indexOf('<tbody>'), html.indexOf('</tbody>'));
  assert.match(rows, new RegExp(`value="\\${OLD}"/><button type="submit" class="linkbutton">get a new number</button>`));
  assert.match(rows, /value="\+12025550143"\/><button type="submit" class="linkbutton">release<\/button>/);
  assert.match(html, new RegExp(`get a new one in the same area code, once every ${FREE_NUMBER_SWAP_DAYS} days`));
  assert.match(html, /can be swapped again from 2026-12-31/);
});
