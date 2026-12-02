-- An incoming call turned away because the balance can't pay for its first minute (services/dialer.ts
-- answerInbound) gets the account the same add-credits email as a refused outgoing call (0052,
-- services/low-balance.ts), saying its number couldn't answer: the caller only hears ringing, and the
-- owner never knew (yshrestha88's number, called twice at $0.21 on Dec 2). low_balance_inbound_at is
-- the latest such call; low_balance_refused_at is set with it, so the email's timing is 0052's.
ALTER TABLE accounts ADD COLUMN low_balance_inbound_at INTEGER;
