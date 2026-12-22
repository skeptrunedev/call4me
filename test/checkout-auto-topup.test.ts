import assert from 'node:assert/strict';
import test from 'node:test';
import type Stripe from 'stripe';
import { accounts, type Account } from '../src/server/services/accounts';
import { autoTopupOf, autoTopups, checkoutOffer } from '../src/server/services/auto-topups';
import { topups } from '../src/server/services/topups';
import { d1 } from './sqlite-d1';

/** A Stripe whose Checkout completes with `choice` and a card kept on the checkout's customer. */
function setup(opts: { choice?: 'on' | 'off'; customer?: string; kept?: boolean } = {}) {
  const { choice = 'on', customer = 'cus_checkout', kept = true } = opts;
  const db = d1();
  const created: Stripe.Checkout.SessionCreateParams[] = [];
  const charges: Record<string, unknown>[] = [];
  const pm = { id: 'pm_new', type: 'card', card: { brand: 'visa', last4: '4242' }, customer: kept ? customer : null };
  const stripe = {
    products: { create: async () => ({ id: 'prod_1' }) },
    promotionCodes: { list: () => [] },
    checkout: {
      sessions: {
        create: async (p: Stripe.Checkout.SessionCreateParams) => (created.push(p), { id: 'cs_1', url: 'https://checkout.stripe.com/x' }),
        retrieve: async () => {
          const monthly = created[0].mode === 'subscription';
          return {
            id: 'cs_1', status: 'complete', payment_status: 'paid', mode: created[0].mode, amount_subtotal: 1000, amount_total: 1000, customer,
            customer_details: { email: 'buyer@example.com' },
            custom_fields: created[0].custom_fields ? [{ key: 'autotopup', type: 'dropdown', dropdown: { value: choice } }] : [],
            payment_intent: monthly ? null : { payment_method: pm },
            invoice: monthly ? { id: 'in_1', status: 'paid', subtotal: 1000 } : null,
            subscription: monthly ? { id: 'sub_1', status: 'active', default_payment_method: pm, items: { data: [{ current_period_end: 1800000000, price: { unit_amount: 1000 } }] } } : null,
          };
        },
        list: async () => ({ data: [{ id: 'cs_1' }] }),
      },
    },
    paymentIntents: { create: async (p: Record<string, unknown>) => (charges.push(p), { id: `pi_${charges.length}`, status: 'succeeded' }) },
  } as unknown as Stripe;
  return { db, stripe, created, charges, t: topups(db, stripe), auto: autoTopups(db, stripe) };
}

const alice = { id: 'acct_alice', email: 'alice@example.com', unmetered: 0 } as Account;
const buy = { amountCents: 1000, origin: 'https://call4.me' };
const run = { messenger: { sendEmail: async () => undefined }, origin: 'https://call4.me' };

for (const monthly of [true, false]) {
  test(`a ${monthly ? 'monthly' : 'one-time'} checkout has auto top-up chosen, and leaving it on saves the card`, async () => {
    const { db, created, t } = setup();
    await t.checkout({ ...buy, monthly, account: alice });
    assert.equal(created[0].custom_fields?.[0].dropdown?.default_value, 'on');
    assert.match(String((created[0].custom_text?.submit as { message: string }).message), /\$20 of credits each time your balance falls below \$5/);
    // A subscription keeps its card by itself, and refuses the option.
    assert.equal(created[0].payment_method_options?.card?.setup_future_usage, monthly ? undefined : 'off_session');
    await t.fulfill('cs_1');
    assert.deepEqual({ ...(await autoTopupOf(db, 'acct_alice')) }, { cents: 2000, belowCents: 500, card: 'visa 4242', error: null });
  });
}

test('turning it off on the payment page, or paying with something Stripe cannot keep, leaves it off', async () => {
  for (const opts of [{ choice: 'off' as const }, { kept: false }]) {
    const { db, t } = setup(opts);
    await t.checkout({ ...buy, monthly: false, account: alice });
    await t.fulfill('cs_1');
    assert.equal((await autoTopupOf(db, 'acct_alice')).cents, null);
    assert.equal(await accounts(db).balanceCents('acct_alice'), 1000);
  }
});

test('reloading the welcome page after turning it off does not turn it back on', async () => {
  const { db, t, auto } = setup();
  await t.checkout({ ...buy, monthly: true, account: alice });
  await t.fulfill('cs_1');
  await auto.off('acct_alice');
  await t.fulfill('cs_1');
  assert.equal((await autoTopupOf(db, 'acct_alice')).cents, null);
});

test('the offer: none when it works already, off for a user who turned it off, their own amounts after a decline', () => {
  assert.deepEqual(checkoutOffer(null), { cents: 2000, belowCents: 500, chosen: true });
  assert.equal(checkoutOffer({ cents: 5000, belowCents: 1000, card: 'visa 1', error: null }), null);
  assert.equal(checkoutOffer({ cents: null, belowCents: 500, card: 'visa 1', error: null })?.chosen, false);
  assert.deepEqual(checkoutOffer({ cents: 5000, belowCents: 1000, card: 'visa 1', error: 'declined' }), { cents: 5000, belowCents: 1000, chosen: true });
});

test('a signed-out purchase never replaces settings that already work', async () => {
  const { db, t } = setup();
  await db.prepare(`UPDATE accounts SET email = 'buyer@example.com', stripe_customer_id = 'cus_old', auto_topup_cents = 5000, auto_topup_below_cents = 1000, auto_topup_payment_method = 'pm_old', auto_topup_card = 'amex 1' WHERE id = 'acct_alice'`).run();
  await t.checkout({ ...buy, monthly: false });
  await t.fulfill('cs_1');
  assert.deepEqual({ ...(await autoTopupOf(db, 'acct_alice')) }, { cents: 5000, belowCents: 1000, card: 'amex 1', error: null });
});

test("claiming a signed-out purchase brings auto top-up, charged on the checkout's own Stripe customer", async () => {
  const { db, t, auto, charges } = setup();
  await db.prepare(`UPDATE accounts SET stripe_customer_id = 'cus_old' WHERE id = 'acct_alice'`).run();
  await t.checkout({ ...buy, monthly: false });
  const done = await t.fulfill('cs_1');
  assert.equal(await t.claim(done!.account.id, alice), true);
  assert.equal((await autoTopupOf(db, 'acct_alice')).cents, 2000);
  await accounts(db).post('acct_alice', -900, 'call', 'spend');
  assert.equal((await auto.chargeDue(run)).paid, 1);
  assert.equal(charges[0].customer, 'cus_checkout');
  assert.equal(charges[0].payment_method, 'pm_new');
});

test('a refund turns it off, so the emptied balance does not charge the card again', async () => {
  const { db, t, auto, charges } = setup();
  await t.checkout({ ...buy, monthly: false, account: alice });
  await t.fulfill('cs_1');
  await t.refunded('pi_paid');
  assert.equal(await accounts(db).balanceCents('acct_alice'), 0);
  assert.deepEqual(await auto.chargeDue(run), { paid: 0, failed: 0, pending: 0 });
  assert.equal(charges.length, 0);
});

test("a call's hold is not spending: the cron charges once the call has used it", async () => {
  const { db, t, auto } = setup();
  await t.checkout({ ...buy, monthly: false, account: alice });
  await t.fulfill('cs_1');
  // The first call holds 30 minutes at $0.25 of the $10.
  await accounts(db).post('acct_alice', -750, 'hold', 'hold:call_1');
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, hold_cents, created_at) VALUES ('call_1', 'acct_alice', '+15555550100', 'x', 'x', '{}', 'dialing', 750, 0)`).run();
  const answered = Date.now();
  assert.equal((await auto.chargeDue(run, answered)).paid, 0);
  await db.prepare(`UPDATE calls SET status = 'in_progress', answered_at = ?, price_cents = 25`).bind(answered).run();
  assert.equal((await auto.chargeDue(run, answered + 10 * 60_000)).paid, 0, '$7.50 left');
  assert.equal((await auto.chargeDue(run, answered + 21 * 60_000)).paid, 1, '$4.75 left');
});
