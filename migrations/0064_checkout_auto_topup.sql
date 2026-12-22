-- Every credits checkout offers auto top-up, on by default (services/auto-topups.ts, checkoutOffer).
-- The terms it offered, and what the buyer left chosen ('on' or 'off'), recorded once when the
-- checkout is fulfilled: later looks at the same checkout never turn it back on.
ALTER TABLE topups ADD COLUMN auto_topup_cents INTEGER;
ALTER TABLE topups ADD COLUMN auto_topup_below_cents INTEGER;
ALTER TABLE topups ADD COLUMN auto_topup_choice TEXT;
-- The Stripe customer the saved card belongs to. A card saved while paying signed out is on that
-- checkout's own customer, not the account's. NULL (cards saved before this): the account's.
ALTER TABLE accounts ADD COLUMN auto_topup_customer_id TEXT;
