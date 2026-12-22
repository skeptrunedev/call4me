import assert from 'node:assert/strict';
import test from 'node:test';
import type Stripe from 'stripe';
import { accounts, type Account } from '../src/server/services/accounts';
import { CLAIM_TABLES, topups } from '../src/server/services/topups';
import { d1 } from './sqlite-d1';

// Dec 22, 2026: a buyer paid $10 signed out, then signed in with Google. Claiming the checkout's
// account failed its delete on the signup_notices and meta_conversions rows claim() didn't know
// about, so they got an error page and the $10 stayed on the account they never signed in to.
test('claiming a checkout account moves its credits, and every table pointing at an account is handled', async () => {
  const db = d1();
  // The account as a signed-out checkout leaves it: paid, announced to Nick, and reported to Meta.
  await db.prepare(`INSERT INTO accounts (id, email, created_at) VALUES ('acct_checkout', 'buyer@example.com', 0)`).run();
  await db.prepare(`INSERT INTO topups (id, account_id, email, amount_cents, monthly, stripe_session_id, status, created_at) VALUES ('topup_1', 'acct_checkout', 'buyer@example.com', 1000, 0, 'cs_1', 'paid', 0)`).run();
  await accounts(db).post('acct_checkout', 1000, 'topup', 'stripe:cs_1', 'card');
  await db.prepare(`INSERT INTO signup_notices (account_id, sent_at) VALUES ('acct_checkout', 0)`).run();
  await db.prepare(`INSERT INTO meta_conversions (conversion_id, account_id, event_name, source_ref, event_at, payload, created_at) VALUES ('purchase:cs_1', 'acct_checkout', 'Purchase', 'cs_1', 0, '{}', 0)`).run();
  await db.prepare(`INSERT INTO drip_sends (account_id, step, sent_at) VALUES ('acct_checkout', 'welcome', 0), ('acct_alice', 'welcome', 0)`).run();

  assert.equal(await topups(db, {} as Stripe).claim('acct_checkout', { id: 'acct_alice' } as Account), true);
  assert.equal(await accounts(db).balanceCents('acct_alice'), 1000);
  assert.equal(await db.prepare(`SELECT 1 FROM accounts WHERE id = 'acct_checkout'`).first(), null);
  assert.equal((await db.prepare(`SELECT account_id FROM meta_conversions`).first<{ account_id: string }>())?.account_id, 'acct_alice');

  // A table added later that claim() doesn't name would fail the delete again.
  const { results } = await db.prepare(`SELECT DISTINCT m.name FROM sqlite_master m, pragma_foreign_key_list(m.name) p WHERE m.type = 'table' AND p."table" = 'accounts'`).all<{ name: string }>();
  const handled = new Set(Object.values(CLAIM_TABLES).flat());
  assert.deepEqual(results.map((r) => r.name).filter((t) => !handled.has(t)), []);
});
