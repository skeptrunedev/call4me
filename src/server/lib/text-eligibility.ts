/**
 * SQL eligibility for a call4me number to have a private text inbox. It applies to numbers (n)
 * joined to accounts (a): the free first number and bought numbers both count; shared call4me
 * numbers, non-US numbers, toll-free numbers, pending/released numbers and zero-data-retention
 * accounts do not.
 */
export const TEXT_NUMBER_ELIGIBLE = `n.status = 'active' AND n.shared = 0 AND n.country = 'US' AND n.number_type = 'local' AND a.zdr = 0`;

/**
 * Accounts that may send texts: ones that actually made a payment (a positive ledger topup or
 * monthly reload, including card payments, Stripe invoices, auto top-ups and USDC), plus
 * unmetered internal accounts. Signup credits and manual adjustment grants alone do not count.
 * Requires aliases numbers n and accounts a in the query.
 */
export const ACCOUNT_PAID_FOR_TEXTS = `(a.unmetered = 1 OR EXISTS (SELECT 1 FROM ledger l WHERE l.account_id = a.id AND l.kind IN ('topup', 'reload') AND l.amount_cents > 0))`;
