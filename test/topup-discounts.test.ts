import assert from 'node:assert/strict';
import test from 'node:test';
import type Stripe from 'stripe';
import { accounts } from '../src/server/services/accounts';
import { topups } from '../src/server/services/topups';
import { d1 } from './sqlite-d1';

async function setup(monthly: boolean, total = 1500) {
  const db = d1();
  const invoice = {
    id: 'in_initial', status: 'paid', subtotal: 3000, amount_paid: total,
    billing_reason: 'subscription_create',
    parent: { subscription_details: { subscription: 'sub_reload' } },
  } as Stripe.Invoice;
  const session = {
    id: 'cs_discount', status: 'complete', payment_status: total ? 'paid' : 'no_payment_required',
    mode: monthly ? 'subscription' : 'payment', amount_subtotal: 3000, amount_total: total,
    customer: 'cus_alice', customer_details: { email: 'alice@example.com' },
    invoice: monthly ? invoice : null,
    subscription: monthly ? {
      id: 'sub_reload', status: 'active', items: { data: [{ current_period_end: 1800000000, price: { unit_amount: 1000 }, quantity: 3 }] },
    } : null,
  } as unknown as Stripe.Checkout.Session;
  // A one-time purchase's PaymentIntent is on its Checkout session; a monthly reload's is on its invoice.
  const invoiceOf: Record<string, string> = { pi_initial: 'in_initial', pi_renewal: 'in_renewal' };
  const stripe = {
    checkout: { sessions: { retrieve: async () => session, list: async ({ payment_intent }: { payment_intent: string }) => ({ data: !monthly && payment_intent === 'pi_one_time' ? [session] : [] }) } },
    invoicePayments: { list: async ({ payment }: { payment: { payment_intent: string } }) => ({ data: invoiceOf[payment.payment_intent] ? [{ invoice: invoiceOf[payment.payment_intent] }] : [] }) },
    paymentIntents: { retrieve: async (id: string) => ({ id, metadata: {} }) },
  } as unknown as Stripe;
  // Quantity was raised from one unit to three in Checkout, then discounted by 50%.
  await db.prepare(`INSERT INTO topups (id, account_id, email, amount_cents, monthly, stripe_session_id, created_at)
    VALUES ('topup_discount', 'acct_alice', 'alice@example.com', 1000, ?, 'cs_discount', 0)`).bind(monthly ? 1 : 0).run();
  return { db, service: topups(db, stripe), ledger: accounts(db), invoice };
}

test('discounted monthly renewal credits the subtotal and reports only money paid', async () => {
  const { service, ledger, invoice } = await setup(true);
  await service.fulfill('cs_discount');
  const renewal = { ...invoice, id: 'in_renewal', billing_reason: 'subscription_cycle' } as Stripe.Invoice;
  assert.deepEqual(await service.invoicePaid(renewal), { accountId: 'acct_alice', cents: 1500 });
  await service.invoicePaid(renewal);
  assert.equal(await ledger.balanceCents('acct_alice'), 6000);
  assert.equal(await service.invoicePaid({ ...renewal, id: 'in_unpaid', status: 'open' }), null);
  assert.equal(await ledger.balanceCents('acct_alice'), 6000);
});

// Dec 2, 2026: a customer asked for his $10 monthly reload back. Refunding it took nothing back out:
// refunded() looked only for a Checkout session, and a subscription's invoices are paid without one.
test('a refunded monthly reload takes back the credits it added, once', async () => {
  const { service, ledger, invoice } = await setup(true);
  await service.fulfill('cs_discount');
  await service.invoicePaid({ ...invoice, id: 'in_renewal', billing_reason: 'subscription_cycle' } as Stripe.Invoice);
  assert.equal(await ledger.balanceCents('acct_alice'), 6000);
  await service.refunded('pi_renewal');
  await service.refunded('pi_renewal');
  assert.equal(await ledger.balanceCents('acct_alice'), 3000, 'the renewal credited 3000, and only that comes back out');
  await service.refunded('pi_initial');
  assert.equal(await ledger.balanceCents('acct_alice'), 0, 'the first invoice, credited at checkout, comes back out too');
});

// Dec 27, 2026: a customer disputed a $30 monthly reload as fraud and still had the $30 it added to spend.
test('a dispute takes the credits back while it holds the money, and a win gives them back', async () => {
  const { service, ledger, invoice } = await setup(true);
  await service.fulfill('cs_discount');
  await service.invoicePaid({ ...invoice, id: 'in_renewal', billing_reason: 'subscription_cycle' } as Stripe.Invoice);
  const dispute = { id: 'du_1', payment_intent: 'pi_renewal' } as Stripe.Dispute;
  await service.disputeWithdrew(dispute);
  await service.disputeWithdrew(dispute);
  assert.equal(await ledger.balanceCents('acct_alice'), 3000);
  await service.disputeReinstated('du_1');
  await service.disputeReinstated('du_1');
  assert.equal(await ledger.balanceCents('acct_alice'), 6000);
  await service.refunded('pi_initial');
  await service.disputeWithdrew({ id: 'du_2', payment_intent: 'pi_initial' } as Stripe.Dispute);
  assert.equal(await ledger.balanceCents('acct_alice'), 3000, 'a refunded payment is not taken back again by its dispute');
});
