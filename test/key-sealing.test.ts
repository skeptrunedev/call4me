import assert from 'node:assert/strict';
import test from 'node:test';
import { keyHint, newApiKey, sha256Hex } from '../src/server/lib/keys';
import { accounts } from '../src/server/services/accounts';
import { d1 } from './sqlite-d1';

/**
 * Nov 28, 2026: a key made outside the Worker for someone who hadn't signed in yet (scripts/
 * install-prompt.ts, for outreach) has no sealed copy, so the account page would have replaced
 * it, and broken their agent, the first time they opened it.
 */
const SECRET = 'test-secret';

test('a sealed key is left as it is, and a key nobody has finds no account', async () => {
  const db = d1();
  const key = await accounts(db).rotateKey('acct_alice', SECRET);
  const before = await db.prepare(`SELECT key_sealed FROM accounts WHERE id = 'acct_alice'`).first<{ key_sealed: string }>();
  assert.equal((await accounts(db).byKey(key, 'another-secret'))?.id, 'acct_alice');
  const after = await db.prepare(`SELECT key_sealed FROM accounts WHERE id = 'acct_alice'`).first<{ key_sealed: string }>();
  assert.equal(after!.key_sealed, before!.key_sealed);
  assert.equal(await accounts(db).byKey(newApiKey(), SECRET), null);
});
