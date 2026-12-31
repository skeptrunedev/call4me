import { now } from '../lib/ids';
import { recordEvent } from './events';

/** alerts: call4me alerts about the account. texts: the owner's own phone getting texts from their call4me texting numbers. */
export type SmsProgram = 'alerts' | 'texts';

export const SMS_CONSENT_VERSION = '2026-10-11';
export const SMS_CONSENT_TEXT = 'I agree to receive automated Call4Me text messages at my selected verified number when a call needs my attention and before a purchased number is released after a failed renewal. Message frequency varies. Message and data rates may apply. Consent is optional and is not a condition of purchase. Reply STOP to unsubscribe or HELP for help.';
// The terms and privacy addresses are part of the wording, so the stored record shows they were given.
export const OWN_TEXTS_CONSENT_VERSION = '2026-12-29';
export const OWN_TEXTS_CONSENT_TEXT = 'I agree to receive call4me texts at my selected verified number: messages my AI agent sends me from my call4me texting numbers, listed on this page and at call4.me/account/texts. Message frequency varies. Message and data rates may apply. Consent is optional and is not a condition of purchase. Reply STOP to opt out, HELP for help. Terms: call4.me/terms#texts. Privacy: call4.me/privacy#texts.';

const DISCLOSURES: Record<SmsProgram, { version: string; text: string }> = {
  alerts: { version: SMS_CONSENT_VERSION, text: SMS_CONSENT_TEXT },
  texts: { version: OWN_TEXTS_CONSENT_VERSION, text: OWN_TEXTS_CONSENT_TEXT },
};

/** SQL: the account's latest choice for the program (e), with the verified number it names (v). */
export const latestConsent = (program: SmsProgram, account = '?') => `sms_consent_events e LEFT JOIN verified_numbers v ON v.id = e.verified_number_id
  WHERE e.id = (SELECT id FROM sms_consent_events WHERE account_id = ${account} AND program = '${program}' ORDER BY id DESC LIMIT 1)`;
/** SQL: that choice is a signup, and the account still has the number verified. */
export const CONSENT_ACTIVE = `e.action = 'subscribe' AND v.status = 'verified' AND v.country = 'US'
  AND v.account_id = e.account_id AND v.phone_number = e.phone_number`;
/** SQL: the first signup of e's opt in, which began after the last withdrawal or change of number. Repeat signups share it. */
export const OPT_IN_START = `(SELECT MIN(s.id) FROM sms_consent_events s WHERE s.account_id = e.account_id AND s.program = e.program
  AND s.id > COALESCE((SELECT MAX(b.id) FROM sms_consent_events b WHERE b.account_id = e.account_id AND b.program = e.program AND b.id < e.id
    AND (b.action = 'revoke' OR b.phone_number <> e.phone_number OR b.verified_number_id IS DISTINCT FROM e.verified_number_id)), 0))`;

export interface SmsConsent {
  phone_number: string;
  consented_at: number;
  revoked_at: number | null;
  active: boolean;
}

export class SmsConsentError extends Error {}

export function smsConsent(db: D1Database, program: SmsProgram) {
  const disclosure = DISCLOSURES[program];
  return {
    /** Future delivery must use this check, including current verified ownership. */
    async current(accountId: string): Promise<SmsConsent | null> {
      const row = await db.prepare(`SELECT e.phone_number, e.consented_at, e.revoked_at,
        CASE WHEN ${CONSENT_ACTIVE} THEN 1 ELSE 0 END AS active
        FROM ${latestConsent(program)}`).bind(accountId).first<Omit<SmsConsent, 'active'> & { active: number }>();
      return row ? { ...row, active: Boolean(row.active) } : null;
    },

    async subscribe(accountId: string, phoneNumber: string): Promise<void> {
      const at = now();
      // Ownership validation and insertion are one statement, preventing a removal race.
      const result = await db.prepare(`INSERT INTO sms_consent_events
        (account_id, verified_number_id, phone_number, action, consented_at, revoked_at, disclosure_version, disclosure_text, created_at, program)
        SELECT account_id, id, phone_number, 'subscribe', ?, NULL, ?, ?, ?, ?
        FROM verified_numbers WHERE account_id = ? AND phone_number = ? AND country = 'US' AND status = 'verified'`)
        .bind(at, disclosure.version, disclosure.text, at, program, accountId, phoneNumber).run();
      if (!result.meta.changes) throw new SmsConsentError('choose a US phone number you have verified on this account.');
      await recordEvent({ DB: db }, { accountId, name: 'sms_consent_subscribed', surface: 'web', props: { program } });
    },

    async revoke(accountId: string): Promise<void> {
      const at = now();
      await db.prepare(`INSERT INTO sms_consent_events
        (account_id, verified_number_id, phone_number, action, consented_at, revoked_at, disclosure_version, disclosure_text, created_at, program)
        SELECT account_id, verified_number_id, phone_number, 'revoke', consented_at, ?, disclosure_version, disclosure_text, ?, program
        FROM sms_consent_events WHERE id = (SELECT id FROM sms_consent_events WHERE account_id = ? AND program = ? ORDER BY id DESC LIMIT 1)
        AND action = 'subscribe'`).bind(at, at, accountId, program).run();
      await recordEvent({ DB: db }, { accountId, name: 'sms_consent_revoked', surface: 'web', props: { program } });
    },
  };
}
