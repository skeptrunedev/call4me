-- A live call's next time limit, where it needs more credits to go on, and its price a minute, kept by
-- its voice session (session.ts scheduleAlarm). Both live only in the session's own storage, so a
-- call's credit projection (call-store.ts projectCredits) counted the account's whole balance as its
-- own: ps06756's three calls to car shippers each saw all $2.24 and were each told 24 minutes, where
-- the first to reach its limit would have taken nearly all of it (Dec 18, 2026). With these on the
-- row, a projection counts what the account's other live calls take at their limits first.
ALTER TABLE calls ADD COLUMN limit_at INTEGER;
ALTER TABLE calls ADD COLUMN price_cents INTEGER;
