/**
 * The install prompt for someone who hasn't signed in yet, carrying a key for their account: for
 * outreach, so they paste it into their agent and place calls without signing up. Opens the
 * account under the email if there is none, the way a purchase before sign-in does (their first
 * sign-in with that email adopts it). Credits are separate: npm run grant.
 *
 *   npm run install-prompt -- <email> <file>
 *
 * Writes the prompt to <file>, readable only by you, and never prints the key. The key is made
 * here and presented once to the site (GET /api/balance), which seals it (services/accounts.ts
 * byKey), so their account page shows this same key rather than replacing it. Refuses an account
 * that already has a key: it may be in use, and their prompt is on their account page.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { balancePath } from '../src/server/lib/call-schema';
import { keyHint, newApiKey, sha256Hex } from '../src/server/lib/keys';
import { installPrompt } from '../src/server/lib/prompts';
import { accounts } from '../src/server/services/accounts';
import { cliD1 } from './d1-cli';

const [email, file] = process.argv.slice(2);
if (!email?.includes('@') || !file) {
  console.error('usage: npm run install-prompt -- <email> <file>');
  process.exit(1);
}
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const origin = `https://${readFileSync('wrangler.jsonc', 'utf8').match(/"CANONICAL_HOST":\s*"([^"]+)"/)![1]}`;
const db = cliD1();
const account = await accounts(db).ensure(email);
const existing = await db.prepare(`SELECT key_hash FROM accounts WHERE id = ?`).bind(account.id).first<{ key_hash: string | null }>();
if (existing?.key_hash) fail(`${account.email} already has a key, which may be in use; their prompt is on ${origin}/account`);

const key = newApiKey();
const set = await db
  .prepare(`UPDATE accounts SET key_hash = ?, key_prefix = ?, key_sealed = NULL WHERE id = ? AND key_hash IS NULL`)
  .bind(await sha256Hex(key), keyHint(key), account.id)
  .run();
if (!set.meta.changes) fail(`${account.email} got a key while this ran; their prompt is on ${origin}/account`);

const res = await fetch(`${origin}${balancePath}`, { headers: { authorization: `Bearer ${key}` } });
if (!res.ok) fail(`${origin}${balancePath} refused the new key (${res.status})`);
const sealed = await db.prepare(`SELECT key_sealed IS NOT NULL AS sealed FROM accounts WHERE id = ?`).bind(account.id).first<{ sealed: number }>();
if (!sealed?.sealed) fail(`the site took the key but didn't seal it, so their account page would replace it: is the byKey sealing deployed?`);

writeFileSync(file, `${installPrompt(origin, key)}\n`, { mode: 0o600 });
console.log(`wrote the install prompt for ${account.email}, with a new key for the account, to ${file}`);
