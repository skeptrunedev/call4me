/**
 * Auto top-up against Stripe test mode (services/auto-topups.ts): the real off-session charges a
 * saved card makes, declines and a card that needs the cardholder, plus the setup Checkout session.
 * Runs on an in-memory D1 with every migration. Needs a sk_test_ key (refuses a live one):
 *   STRIPE_SECRET_KEY=sk_test_... npm run test:auto-topup:stripe
 * or with the key in .dev.vars.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { d1 } from '../test/sqlite-d1';
import { autoTopups } from '../src/server/services/auto-topups';
import { accounts, type Account } from '../src/server/services/accounts';
import { makeStripe, topups } from '../src/server/services/topups';

const key = process.env.STRIPE_SECRET_KEY ?? readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8').match(/^STRIPE_SECRET_KEY=(.+)$/m)?.[1]?.trim();
if (!key?.startsWith('sk_test_')) throw new Error('needs a Stripe test key (sk_test_...)');
const stripe = makeStripe(key);
const emails: string[] = [];
const opts = { messenger: { sendEmail: async (_to: string, subject: string) => void emails.push(subject) }, origin: 'https://call4.me' };

/** A fresh account with a test customer holding `card` (a Stripe test PaymentMethod), below its threshold. */
async function scenario(card: string) {
  const db = d1();
  const customer = await stripe.customers.create({ email: 'alice@example.com', metadata: { app: 'callbay', test: 'auto-topup' } });
  const pm = await stripe.paymentMethods.attach(card, { customer: customer.id });
  await db.prepare(`UPDATE accounts SET stripe_customer_id = ?, auto_topup_payment_method = ?, auto_topup_card = 'test card', auto_topup_cents = 2000, auto_topup_below_cents = 500 WHERE id = 'acct_alice'`).bind(customer.id, pm.id).run();
  return { db, t: autoTopups(db, stripe), customer: customer.id };
}

const results: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  results.push(`ok ${name}`);
  console.log(`ok ${name}`);
}

await check('a good card is charged off session and credited', async () => {
  const { db, t } = await scenario('pm_card_visa');
  assert.deepEqual(await t.chargeDue(opts), { paid: 1, failed: 0, pending: 0 });
  const row = await db.prepare(`SELECT payment_intent_id AS pi FROM auto_topups`).first<{ pi: string }>();
  const pi = await stripe.paymentIntents.retrieve(row!.pi);
  assert.equal(pi.status, 'succeeded');
  assert.equal(pi.amount, 2000);
  assert.equal(pi.metadata.kind, 'auto_topup');
  assert.equal(await accounts(db).balanceCents('acct_alice'), 2000);
  // The refund path reads the same PaymentIntent.
  await stripe.refunds.create({ payment_intent: pi.id });
  await t.refunded(await stripe.paymentIntents.retrieve(pi.id));
  assert.equal(await accounts(db).balanceCents('acct_alice'), 0);
});

await check('a declined card turns auto top-up off and emails', async () => {
  const { t } = await scenario('pm_card_chargeCustomerFail');
  assert.deepEqual(await t.chargeDue(opts), { paid: 0, failed: 1, pending: 0 });
  assert.ok((await t.get('acct_alice')).error);
  assert.equal(emails.at(-1), 'call4me auto top-up failed');
});

await check('a card that needs the cardholder (3DS) fails cleanly', async () => {
  const { t } = await scenario('pm_card_authenticationRequired');
  const r = await t.chargeDue(opts);
  assert.equal(r.paid, 0);
  assert.equal(r.failed, 1);
  assert.ok((await t.get('acct_alice')).error);
});

await check('the setup Checkout session is accepted by Stripe', async () => {
  const { t } = await scenario('pm_card_visa');
  const url = await t.saveCardCheckout({ id: 'acct_alice', email: 'alice@example.com' } as Account, 'https://call4.me');
  assert.match(url, /^https:\/\/checkout\.stripe\.com\//);
});

await check('credits checkouts offering auto top-up are accepted, chosen, monthly and one-time', async () => {
  for (const monthly of [true, false]) {
    const { db } = await scenario('pm_card_visa');
    await db.prepare(`UPDATE accounts SET auto_topup_cents = NULL, auto_topup_below_cents = NULL WHERE id = 'acct_alice'`).run();
    await topups(db, stripe).checkout({ amountCents: 1000, monthly, adjustable: monthly, origin: 'https://call4.me', account: { id: 'acct_alice', email: 'alice@example.com', unmetered: 0 } as Account });
    const { id } = (await db.prepare(`SELECT stripe_session_id AS id FROM topups`).first<{ id: string }>())!;
    const session = await stripe.checkout.sessions.retrieve(id);
    assert.equal(session.custom_fields[0].dropdown?.default_value, 'on');
    await stripe.checkout.sessions.expire(id);
  }
});

console.log(`\n${results.length} passed`);
