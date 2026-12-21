#!/usr/bin/env node
/**
 * Move some calls from one account to another, with what they cost: each call's hold, release,
 * charge and refund on the ledger, and the scheduled call that placed it. For when calls made for
 * someone else ran on the wrong account, e.g. Morph's datacenter calls on Nick's own unmetered one.
 * Afterwards the receiving account owes what those calls cost and the sending one gets it back.
 *
 *   npm run move-calls -- <from email> <to email> <ids file>          show what would move (production D1)
 *   npm run move-calls -- <from email> <to email> <ids file> --yes    move
 *   npm run move-calls -- ... [--create] [--local]
 *
 * The ids file holds call ids (call_...), one per line or as a JSON array. --create opens the
 * receiving account the way a purchase before sign-in does: its first sign-in with that email adopts it.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const where = args.includes('--local') ? '--local' : '--remote';
const confirmed = args.includes('--yes');
const create = args.includes('--create');
const [fromEmail, toEmail, idsFile] = args.filter((a) => !a.startsWith('--')).map((a) => a?.trim());
if (!fromEmail?.includes('@') || !toEmail?.includes('@') || !idsFile || fromEmail.toLowerCase() === toEmail.toLowerCase()) {
  console.error('usage: npm run move-calls -- <from email> <to email> <ids file> [--yes] [--create] [--local]');
  process.exit(1);
}

const text = readFileSync(idsFile, 'utf8').trim();
const ids = [...new Set(text.startsWith('[') ? JSON.parse(text) : text.split(/\s+/))];
if (!ids.length || ids.some((id) => !/^call_[a-z0-9]+$/.test(id))) {
  console.error(`${idsFile} must hold call ids (call_...)`);
  process.exit(1);
}

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
function d1(sql) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'callbay', where, '--json', '--command', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(out).at(-1).results;
}
const accountId = (email) => d1(`SELECT id FROM accounts WHERE email = ${sqlString(email.toLowerCase())}`)[0]?.id;
const balance = (id) => d1(`SELECT COALESCE(SUM(amount_cents), 0) AS b FROM ledger WHERE account_id = ${sqlString(id)}`)[0].b;
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;

const from = accountId(fromEmail);
if (!from) {
  console.error(`no account for ${fromEmail}.`);
  process.exit(1);
}
let to = accountId(toEmail);
if (!to && !create) {
  console.error(`no account for ${toEmail}; pass --create to open it.`);
  process.exit(1);
}

const f = sqlString(from);
// One JSON array keeps the statement small enough for D1 however many calls move.
const idList = `SELECT value FROM json_each(${sqlString(JSON.stringify(ids))})`;
// Every ledger entry a call makes is keyed by its id: hold:<id>, release:<id>, call:<id>, refund:<id>,
// and each extension's hold:<id>:<n> (services/call-store.ts), matched by range as services/zdr.ts does.
const calls = `json_each(${sqlString(JSON.stringify(ids))}) c`;
const callEntries = `id IN (SELECT l.id FROM ${calls} JOIN ledger l ON l.ref IN ('hold:' || c.value, 'release:' || c.value, 'call:' || c.value, 'refund:' || c.value)
  UNION ALL SELECT l.id FROM ${calls} JOIN ledger l ON l.ref > 'hold:' || c.value || ':' AND l.ref < 'hold:' || c.value || ';')`;

const [found] = d1(`SELECT (SELECT count(*) FROM calls WHERE account_id = ${f} AND id IN (${idList})) AS calls,
  (SELECT COALESCE(SUM(billed_seconds), 0) FROM calls WHERE account_id = ${f} AND id IN (${idList})) AS seconds,
  (SELECT count(*) FROM ledger WHERE account_id = ${f} AND ${callEntries}) AS entries,
  (SELECT COALESCE(SUM(amount_cents), 0) FROM ledger WHERE account_id = ${f} AND ${callEntries}) AS cents,
  (SELECT count(*) FROM scheduled_calls WHERE account_id = ${f} AND call_id IN (${idList})) AS scheduled`);
if (found.calls !== ids.length) {
  console.error(`${ids.length - found.calls} of the ${ids.length} calls aren't on ${fromEmail}; nothing moved.`);
  process.exit(1);
}
console.log(`${fromEmail} -> ${toEmail}${to ? '' : ' (new account)'}: ${found.calls} calls, ${Math.round(found.seconds / 60)} min, ${found.entries} ledger entries costing ${dollars(-found.cents)}, ${found.scheduled} scheduled calls`);
if (!confirmed) {
  console.log('nothing moved; rerun with --yes to move.');
  process.exit(0);
}

if (!to) {
  // Same row accounts.ensure() makes for a purchase before sign-in.
  d1(`INSERT OR IGNORE INTO accounts (id, email, created_at) VALUES (${sqlString(randomUUID().replace(/-/g, '').slice(0, 16))}, ${sqlString(toEmail.toLowerCase())}, ${Date.now()})`);
  to = accountId(toEmail);
}
const t = sqlString(to);
d1(
  [
    `UPDATE calls SET account_id = ${t} WHERE account_id = ${f} AND id IN (${idList})`,
    `UPDATE ledger SET account_id = ${t} WHERE account_id = ${f} AND ${callEntries}`,
    `UPDATE scheduled_calls SET account_id = ${t} WHERE account_id = ${f} AND call_id IN (${idList})`,
  ].join(';\n'),
);
console.log(`moved. ${fromEmail} balance ${dollars(balance(from))}, ${toEmail} balance ${dollars(balance(to))}.`);
