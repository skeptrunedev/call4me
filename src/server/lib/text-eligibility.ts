/**
 * SQL eligibility for a call4me number to have a private text inbox. It applies to numbers (n)
 * joined to accounts (a): the free first number and bought numbers both count; shared call4me
 * numbers, non-US numbers, toll-free numbers, pending/released numbers and zero-data-retention
 * accounts do not.
 */
export const TEXT_NUMBER_ELIGIBLE = `n.status = 'active' AND n.shared = 0 AND n.country = 'US' AND n.number_type = 'local' AND a.zdr = 0`;
