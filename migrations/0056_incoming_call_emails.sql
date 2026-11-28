-- An account can have each call call4me answers on its numbers emailed to it once the call is
-- written up (services/incoming-emails.ts): a business calling back about a task, or a message
-- taken. incoming_call_emails_since is when the account turned it on (NULL: off), so calls that
-- ended before then are never emailed. Per call, the sent/rejected marks and the claim are the
-- low-credit email's (0047).
ALTER TABLE accounts ADD COLUMN incoming_call_emails_since INTEGER;
ALTER TABLE calls ADD COLUMN incoming_email_sent_at INTEGER;
ALTER TABLE calls ADD COLUMN incoming_email_rejected_at INTEGER;
ALTER TABLE calls ADD COLUMN incoming_email_claim_until INTEGER;
CREATE INDEX calls_incoming_email_pending ON calls(ended_at) WHERE direction = 'inbound' AND answered_at IS NOT NULL AND incoming_email_sent_at IS NULL AND incoming_email_rejected_at IS NULL;
