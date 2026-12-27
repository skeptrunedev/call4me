import assert from 'node:assert/strict';
import test from 'node:test';
import Stripe from 'stripe';
import { d1 } from './sqlite-d1';
import { autoTopups, discounted, MAX_PER_DAY } from '../src/server/services/auto-topups';
import { accounts } from '../src/server/services/accounts';
import { topups } from '../src/server/services/topups';

type Create = (params: Record<string, unknown>, opts: { idempotencyKey: string }) => Promise<unknown>;

function setup(create: Create) {
  const db = d1();
  const calls: { params: Record<string, unknown>; key: string }[] = [];
  const stripe = {
    promotionCodes: { list: () => [] },
    paymentIntents: {
      create: (params: Record<string, unknown>, opts: { idempotencyKey: string }) => (calls.push({ params, key: opts.idempotencyKey }), create(params, opts)),
      cancel: async () => ({}),
    },
  } as unknown as Stripe;
  const emails: { to: string; subject: string; text: string }[] = [];
  const messenger = { sendEmail: async (to: string, subject: string, text: string) => void emails.push({ to, subject, text }) };
  return { db, stripe, calls, emails, messenger, t: autoTopups(db, stripe) };
}

async function enable(db: D1Database, balanceCents: number) {
  await db.prepare(`UPDATE accounts SET stripe_customer_id = 'cus_1', auto_topup_payment_method = 'pm_1', auto_topup_card = 'visa 4242', auto_topup_cents = 2000, auto_topup_below_cents = 500 WHERE id = 'acct_alice'`).run();
  if (balanceCents) await accounts(db).post('acct_alice', balanceCents, 'adjustment', 'seed');
}

const succeeded: Create = async (p) => ({ id: `pi_${Math.random()}`, status: 'succeeded', amount: p.amount });
const origin = 'https://call4.me';

test('charges the saved card off session once the balance is under the threshold, and credits it', async () => {
  const { db, t, calls, messenger } = setup(succeeded);
  await enable(db, 300);
  const r = await t.chargeDue({ messenger, origin });
  assert.deepEqual(r, { paid: 1, failed: 0, pending: 0 });
  assert.equal(calls[0].params.off_session, true);
  assert.equal(calls[0].params.payment_method, 'pm_1');
  assert.match(calls[0].key, /^autotopup:/);
  assert.equal(await accounts(db).balanceCents('acct_alice'), 2300);
  // Now above the threshold: nothing more.
  assert.deepEqual(await t.chargeDue({ messenger, origin }), { paid: 0, failed: 0, pending: 0 });
});

test('leaves accounts above the threshold, turned off, or without a card alone', async () => {
  const { db, t, calls, messenger } = setup(succeeded);
  await enable(db, 900);
  await t.chargeDue({ messenger, origin });
  await db.prepare(`UPDATE accounts SET auto_topup_cents = NULL`).run();
  await db.prepare(`DELETE FROM ledger`).run();
  await t.chargeDue({ messenger, origin });
  assert.equal(calls.length, 0);
});

test('a declined card turns it off and emails the user', async () => {
  const { db, t, emails, messenger } = setup(async () => {
    throw new Stripe.errors.StripeCardError({ message: 'Your card was declined.', type: 'card_error' } as never);
  });
  await enable(db, 0);
  assert.deepEqual(await t.chargeDue({ messenger, origin }), { paid: 0, failed: 1, pending: 0 });
  assert.equal((await t.get('acct_alice')).error, 'Your card was declined.');
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /declined/);
  // Off until a card is saved again.
  assert.deepEqual(await t.chargeDue({ messenger, origin }), { paid: 0, failed: 0, pending: 0 });
});

test('a charge Stripe never answered is retried under the same idempotency key', async () => {
  let fail = true;
  const { db, t, calls, messenger } = setup(async (p) => {
    if (fail) throw new Error('network');
    return succeeded(p, { idempotencyKey: '' });
  });
  await enable(db, 0);
  assert.equal((await t.chargeDue({ messenger, origin })).pending, 1);
  fail = false;
  assert.equal((await t.chargeDue({ messenger, origin }, Date.now() + 1000)).paid, 1);
  assert.equal(calls[0].key, calls[1].key);
  assert.equal(await accounts(db).balanceCents('acct_alice'), 2000);
});

test('stops at the daily cap however fast calls spend it', async () => {
  const { db, t, messenger } = setup(succeeded);
  await enable(db, 0);
  let at = Date.now();
  for (let i = 0; i < MAX_PER_DAY + 2; i++) {
    await t.chargeDue({ messenger, origin }, at);
    // Spend it all again, then wait out the gap.
    await accounts(db).post('acct_alice', -(await accounts(db).balanceCents('acct_alice')), 'call', `spend${i}`);
    at += 3 * 60_000;
  }
  const { n } = (await db.prepare(`SELECT COUNT(*) AS n FROM auto_topups WHERE status = 'paid'`).first<{ n: number }>())!;
  assert.equal(n, MAX_PER_DAY);
});

test('the webhook credits a charge that settled after its run, once', async () => {
  const { db, stripe, t, messenger } = setup(async (p) => ({ id: 'pi_slow', status: 'processing', amount: p.amount }));
  await enable(db, 0);
  assert.equal((await t.chargeDue({ messenger, origin })).pending, 1);
  const { id } = (await db.prepare(`SELECT id FROM auto_topups`).first<{ id: string }>())!;
  const pi = { id: 'pi_slow', status: 'succeeded', amount: 2000, metadata: { app: 'callbay', kind: 'auto_topup', auto_topup_id: id, account_id: 'acct_alice' } } as unknown as Stripe.PaymentIntent;
  assert.equal(await t.settle(pi), true);
  await t.settle(pi);
  assert.equal(await accounts(db).balanceCents('acct_alice'), 2000);
  Object.assign(stripe, { checkout: { sessions: { list: async () => ({ data: [] }) } }, invoicePayments: { list: async () => ({ data: [] }) } });
  Object.assign(stripe.paymentIntents, { retrieve: async () => pi });
  await topups(db, stripe).refunded('pi_slow');
  assert.equal(await accounts(db).balanceCents('acct_alice'), 0);
});

test("a customer's lifetime discount lowers the charge, not the credits", async () => {
  const { db, stripe, calls, messenger } = setup(succeeded);
  (stripe as unknown as { promotionCodes: unknown }).promotionCodes = {
    list: () => [{ id: 'promo_1', promotion: { coupon: { valid: true, duration: 'forever', percent_off: 25 } } }],
  };
  await enable(db, 0);
  await autoTopups(db, stripe).chargeDue({ messenger, origin });
  assert.equal(calls[0].params.amount, 1500);
  assert.equal(await accounts(db).balanceCents('acct_alice'), 2000);
  assert.equal(discounted(2000, { amount_off: 1990 } as Stripe.Coupon), 50);
});

test('chargeNow tops up one account on the spot, and only once while it is claimed or above', async () => {
  const { db, t, calls, messenger } = setup(succeeded);
  await enable(db, 0);
  assert.equal(await t.chargeNow('acct_alice', { messenger, origin }), true);
  assert.equal(await t.chargeNow('acct_alice', { messenger, origin }), false);
  assert.equal(calls.length, 1);
  assert.equal(await t.chargeNow('acct_bob', { messenger, origin }), false);
});
