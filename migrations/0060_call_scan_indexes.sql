-- Indexes so the queries run on every page and every minute stop reading the whole calls table.
-- D1 runs one query at a time per database, so each read of every call (about 17,000 rows with their
-- transcripts, ~0.1s) held up every other request, and longer as calls pile up: D1 refused requests
-- as overloaded on Dec 15, 2026 at 6:02 AM PT. Its query insights for the week before showed the
-- footer's usage totals (services/stats.ts) as the biggest load, then the zero data retention purge
-- (services/zdr.ts, which now reads its two existing partial indexes), with the lost-call sweep
-- (services/dialer.ts settleLost) and the voice deploy's live-call count (scripts/deploy-voice.sh)
-- reading every call too. test/query-plans.test.ts keeps them off full scans.

-- The footer's totals, for the calls the carrier connected: both columns it reads, so it counts from
-- the index alone. Led by telnyx_call_control_id because SQLite otherwise walks the unique index on
-- that column for its IS NOT NULL and reads every call row anyway.
CREATE INDEX calls_usage ON calls(telnyx_call_control_id, billed_seconds) WHERE telnyx_call_control_id IS NOT NULL;

-- Calls by status, for the sweep and the deploy's count of live calls.
CREATE INDEX calls_status ON calls(status, created_at);
