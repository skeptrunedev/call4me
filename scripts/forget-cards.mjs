#!/usr/bin/env node
/**
 * Remove a customer's saved payment methods (cards and Link) from Stripe when they ask us to forget
 * their card, and turn auto top-up off with them. Refused while auto top-up, a monthly reload or a
 * supporter subscription still charges one. Only production holds the live Stripe key, so this
 * asks it (routes/public.tsx /ops/forget-cards) with CALL4ME_OPS_SECRET, its OPS_SECRET.
 *
 *   npm run forget-cards -- <email>
 */
import { execFileSync } from 'node:child_process';

const [email, ...rest] = process.argv.slice(2);
if (!email?.includes('@') || rest.length) {
  console.error('usage: npm run forget-cards -- <email>');
  process.exit(1);
}
const secret = process.env.CALL4ME_OPS_SECRET;
if (!secret) {
  console.error("set CALL4ME_OPS_SECRET (production's OPS_SECRET) first");
  process.exit(1);
}

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'callbay', '--remote', '--json', '--command', `SELECT id FROM accounts WHERE email = ${sqlString(email.trim().toLowerCase())}`], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
});
const [found] = JSON.parse(out)[0].results;
if (!found) {
  console.error(`no account for ${email}`);
  process.exit(1);
}

const res = await fetch(`https://call4.me/ops/forget-cards/${encodeURIComponent(found.id)}`, { method: 'POST', headers: { authorization: `Bearer ${secret}` } });
if (!res.ok) {
  console.error(`not removed: call4.me answered ${res.status} ${(await res.text()).slice(0, 200)}`);
  process.exit(1);
}
const { removed } = await res.json();
console.log(removed.length ? `${email}: removed ${removed.join(', ')}; auto top-up is off` : `${email} had no saved payment method; auto top-up is off`);
