-- The email for each incoming call (0056) is on for every account unless it's turned off. Nobody was
-- told they had a message: of 46 calls answered in three days, one was emailed (Jan 1, 2027).
-- incoming_call_emails_chosen marks the accounts that set it themselves: a call with zero data
-- retention is only ever emailed to those (services/incoming-emails.ts), so those accounts stay as they were.
-- So do X sign-ins with no email of their own (lib/auth.ts accountForUser).
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS incoming_call_emails_chosen BIGINT NOT NULL DEFAULT 0;
UPDATE accounts SET incoming_call_emails_chosen = 1 WHERE incoming_call_emails_since IS NOT NULL;
UPDATE accounts SET incoming_call_emails_since = (EXTRACT(EPOCH FROM now()) * 1000)::BIGINT WHERE incoming_call_emails_since IS NULL AND zdr = 0 AND email NOT LIKE '%@users.invalid';
