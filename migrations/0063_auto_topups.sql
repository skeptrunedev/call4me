-- Auto top-up (services/auto-topups.ts): when an account's balance falls below auto_topup_below_cents,
-- the every-minute cron charges its saved card (auto_topup_payment_method, saved through a Stripe
-- Checkout setup session) auto_topup_cents off session and credits it. auto_topup_cents NULL is off.
-- A declined charge turns it off and records why (auto_topup_error), and the user is emailed.
ALTER TABLE accounts ADD COLUMN auto_topup_cents INTEGER;
ALTER TABLE accounts ADD COLUMN auto_topup_below_cents INTEGER;
ALTER TABLE accounts ADD COLUMN auto_topup_payment_method TEXT;
ALTER TABLE accounts ADD COLUMN auto_topup_card TEXT;
ALTER TABLE accounts ADD COLUMN auto_topup_error TEXT;
ALTER TABLE accounts ADD COLUMN auto_topup_claim_until INTEGER;

-- Each charge. Its id is the Stripe idempotency key, so a run that dies after charging and is retried
-- gets the same PaymentIntent back instead of charging twice. The ledger credit is ref autotopup:<id>.
CREATE TABLE auto_topups (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  cents INTEGER NOT NULL, -- credits it adds
  charged_cents INTEGER NOT NULL, -- what the card pays: less with the customer's lifetime discount
  status TEXT NOT NULL, -- pending, paid, failed, refunded
  payment_intent_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX auto_topups_account ON auto_topups (account_id, created_at);
-- At most one charge in flight per account.
CREATE UNIQUE INDEX auto_topups_one_pending ON auto_topups (account_id) WHERE status = 'pending';
