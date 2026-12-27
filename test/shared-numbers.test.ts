import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { checkDialable } from '../src/server/lib/phone';
import type { Account } from '../src/server/services/accounts';
import { pricePerMinuteTo } from '../src/server/services/dialer';
import { answeringAccountId, placesCallsTo, ringablePhone } from '../src/server/services/numbers';
import { d1 } from './sqlite-d1';

/**
 * A number call4me shares: alice's Israel number, flagged shared, lets bob (who holds none there)
 * call Israel and go out from it. Callbacks to it reach whoever last called the business.
 */
const SHARED = '+972555077581';
const business = checkDialable('+97235551234');
if (!business.ok) throw new Error('test number');
let db: D1Database;
let env: Env;

async function addNumber(account: string, phone: string, country: string, shared = 0) {
  await db
    .prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at, shared) VALUES (?, ?, ?, ?, 'mobile', 0, 360, 0, 'active', 0, ?)`)
    .bind(`num_${phone}`, account, phone, country, shared)
    .run();
}

async function placed(account: string, from: string, to: string, at: number) {
  await db
    .prepare(`INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, created_at) VALUES (?, ?, 'outbound', ?, ?, 'clinic', 'book', '{}', 'completed', 0, ?)`)
    .bind(`call_${account}_${at}`, account, to, from, at)
    .run();
}

beforeEach(() => {
  db = d1();
  env = { DB: db, TELNYX_API_KEY: 'test', TELNYX_CONNECTION_ID: 'conn' } as unknown as Env;
});

test('any account calls any country the carrier connects, China at its own price, but no Chinese phone is rung to join a call', async () => {
  const shop = checkDialable('+86 755 8439 1000');
  if (!shop.ok) throw new Error('test number');
  assert.equal(placesCallsTo(shop.country), true);
  assert.equal(placesCallsTo('RU'), true);
  assert.equal(placesCallsTo('KP'), false);
  assert.equal(pricePerMinuteTo(env, shop.e164, '+15732851172'), 115);
  // Opened Dec 27 at the carrier's price for the caller ID and the kind of number called, so no call
  // is billed at a loss: a Belgian mobile costs more than a landline from a US number, and the
  // standard price from a Dutch one.
  assert.ok(pricePerMinuteTo(env, '+74959379797', '+15732851172') > 25);
  assert.equal(pricePerMinuteTo(env, '+3225551234', '+15732851172'), 25);
  assert.ok(pricePerMinuteTo(env, '+32470123456', '+15732851172') > 25);
  assert.equal(pricePerMinuteTo(env, '+32470123456', '+31201234567'), 25);
  assert.equal(await ringablePhone(db, 'acct_bob', '+86 189 1891 0000'), null);
  assert.equal(await ringablePhone(db, 'acct_bob', '+65 9123 4567'), '+6591234567');
  // Opened Dec 27, a Turkish phone joins only for an account with a number there (that leg isn't
  // billed), and a Russian one, dearer, never does.
  assert.equal(await ringablePhone(db, 'acct_bob', '+90 532 123 4567'), null);
  await addNumber('acct_bob', '+902121234567', 'TR');
  assert.equal(await ringablePhone(db, 'acct_bob', '+90 532 123 4567'), '+905321234567');
  await addNumber('acct_bob', '+74951234567', 'RU');
  assert.equal(await ringablePhone(db, 'acct_bob', '+7 916 123 4567'), null);
});

test('a stranger, or a business called too long ago, reaching a shared number is answered by no one', async () => {
  await addNumber('acct_alice', SHARED, 'IL', 1);
  const at = Date.parse('2026-10-07T12:00:00Z');
  assert.equal(await answeringAccountId(db, SHARED, '+97239999999', at), null);
  await placed('acct_bob', SHARED, business.e164, at - 15 * 86_400_000);
  assert.equal(await answeringAccountId(db, SHARED, business.e164, at), null);
});
