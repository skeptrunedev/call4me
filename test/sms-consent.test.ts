import assert from 'node:assert/strict';
import test from 'node:test';
import { smsConsent, SmsConsentError, SMS_CONSENT_TEXT, SMS_CONSENT_VERSION } from '../src/server/services/sms-consent';
import { d1 } from './sqlite-d1';

async function verified(db: D1Database, id = 'v1', account = 'acct_alice', country = 'US', status = 'verified', phone = '+12025550123') {
  await db.prepare(`INSERT INTO verified_numbers (id, account_id, phone_number, country, method, status, created_at, verified_at) VALUES (?, ?, ?, ?, 'call', ?, 1, 2)`)
    .bind(id, account, phone, country, status).run();
}

test('SMS consent records exact disclosure and retains history through withdrawal and renewed consent', async () => {
  const db = d1();
  const consent = smsConsent(db, 'alerts');
  await verified(db);
  await consent.subscribe('acct_alice', '+12025550123');
  assert.equal((await consent.current('acct_alice'))?.active, true);
  const original = await db.prepare('SELECT * FROM sms_consent_events').first<Record<string, unknown>>();
  assert.equal(original?.disclosure_text, SMS_CONSENT_TEXT);
  assert.equal(original?.disclosure_version, SMS_CONSENT_VERSION);
  await consent.revoke('acct_alice');
  assert.equal((await consent.current('acct_alice'))?.active, false);
  assert.ok((await consent.current('acct_alice'))?.revoked_at);
  await consent.revoke('acct_alice');
  await consent.subscribe('acct_alice', '+12025550123');
  assert.equal((await consent.current('acct_alice'))?.active, true);
  assert.deepEqual(await db.prepare('SELECT * FROM sms_consent_events WHERE id = 1').first(), original);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM sms_consent_events').first<{n:number}>())?.n, 3);
});
