-- Consent is per program. 'alerts' is call4me alerts. 'texts' lets the owner's own verified phone
-- get texts from their call4me texting numbers, which may otherwise only reply to people who texted first.
ALTER TABLE sms_consent_events ADD COLUMN program TEXT NOT NULL DEFAULT 'alerts' CHECK (program IN ('alerts', 'texts'));
DROP INDEX sms_consent_events_account;
CREATE INDEX sms_consent_events_program ON sms_consent_events(account_id, program, id DESC);
