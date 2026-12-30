-- Read-path indexes after moving request traffic to Postgres.

-- balanceCents() sums amount_cents for one account; covering the column allows an index-only scan.
CREATE INDEX IF NOT EXISTS ledger_account_amount ON ledger (account_id, amount_cents);

-- Ordered call pages filter by account and sort by (created_at DESC, id DESC).
DROP INDEX IF EXISTS calls_account;
CREATE INDEX IF NOT EXISTS calls_account_ordered ON calls (account_id, created_at DESC, id DESC);

-- followCall's lightweight poll counts unanswered questions for a call.
CREATE INDEX IF NOT EXISTS call_questions_open ON call_questions (call_id) WHERE answer IS NULL;
