/**
 * Provision private texting for every eligible call4me number (active, unshared US local number on
 * an account without zero data retention), including the free first number. Each number gets its
 * own Telnyx messaging profile with the v2 webhook and STOP/START confirmations, a campaign
 * assignment when the campaign is approved, and an sms_inboxes row.
 *
 *   npm run texts:enable -- [--yes] [--number +1...] [--limit N] [--local|--staging] [--skip-campaign]
 *
 * Without --yes it only prints what it would do. With --yes it writes to Telnyx and then applies
 * the inbox rows to the database in one D1 file. Safe to rerun: existing sending inboxes are skipped.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { newId, now } from '../src/server/lib/ids';
import { ACCOUNT_PAID_FOR_TEXTS, TEXT_NUMBER_ELIGIBLE } from '../src/server/lib/text-eligibility';
import { CampaignPendingError, ensureCampaignAssignment, ensureTextProfile } from '../src/server/services/text-provisioning';
import { cliD1 } from './d1-cli';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const valueOf = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const apply = flags.has('--yes');
const local = flags.has('--local');
const staging = flags.has('--staging');
if (local && staging) throw new Error('use one of --local or --staging');
if ([...flags].some((f) => !['--yes', '--local', '--staging', '--skip-campaign', '--number', '--limit'].includes(f))) throw new Error('unknown flag');
const limit = valueOf('--limit') ? Number(valueOf('--limit')) : undefined;
if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error('--limit must be a positive integer');
const only = valueOf('--number');

const configFile = staging ? 'wrangler.staging.jsonc' : 'wrangler.jsonc';
const config = readFileSync(configFile, 'utf8');
const host = config.match(/"CANONICAL_HOST":\s*"([^"]+)"/)?.[1];
const campaignId = flags.has('--skip-campaign') ? undefined : config.match(/"TEXT_CAMPAIGN_ID":\s*"([^"]+)"/)?.[1];
if (!host) throw new Error(`no CANONICAL_HOST in ${configFile}`);
if (!process.env.TELNYX_API_KEY) throw new Error('TELNYX_API_KEY must be set');

const db = cliD1(local ? '--local' : '--remote', staging ? 'staging' : 'production');
const env = {
  DB: db, TELNYX_API_KEY: process.env.TELNYX_API_KEY, CANONICAL_HOST: host, TEXT_CAMPAIGN_ID: campaignId,
} as unknown as Env;

const { results: numbers } = await db.prepare(`SELECT n.id, n.account_id, n.phone_number, ${ACCOUNT_PAID_FOR_TEXTS} AS paid
  FROM numbers n JOIN accounts a ON a.id = n.account_id
  WHERE ${TEXT_NUMBER_ELIGIBLE}${only ? ' AND n.phone_number = ?' : ''}
  ORDER BY n.created_at, n.id${limit ? ' LIMIT ?' : ''}`)
  .bind(...(only ? [only] : []), ...(limit ? [limit] : []))
  .all<{ id: string; account_id: string; phone_number: string; paid: number }>();
const { results: inboxes } = await db.prepare('SELECT id, number_id, profile_id, sending FROM sms_inboxes')
  .all<{ id: string; number_id: string; profile_id: string; sending: number }>();
const inboxByNumber = new Map(inboxes.map((i) => [i.number_id, i]));
const todo = numbers.filter((n) => {
  const inbox = inboxByNumber.get(n.id);
  if (!inbox) return true;
  if (inbox.sending === 1) return false;
  return Boolean(n.paid);
});

console.log(`${numbers.length} eligible numbers; ${numbers.filter((n) => n.paid).length} on paying accounts; ${todo.length} need provisioning${campaignId ? '' : ' (campaign skipped)'}`);
if (!todo.length) process.exit(0);
if (!apply) {
  console.log(`would provision ${todo.length} numbers${limit ? ` (limit ${limit})` : ''}; add --yes to apply`);
  process.exit(0);
}

const quote = (value: string | number) => typeof value === 'number' ? String(value) : `'${value.replace(/'/g, "''")}'`;
async function mapLimit<T, R>(items: T[], size: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

let campaignPending = false;
const sql: string[] = [];
const stamp = now();
let ready = 0;
let sending = 0;
let failed = 0;
let pending = 0;

await mapLimit(todo, 8, async (row, index) => {
  let profileId: string;
  try {
    profileId = await ensureTextProfile(env, row.phone_number);
  } catch (err) {
    failed++;
    console.error('profile failed', row.phone_number, err instanceof Error ? err.message : String(err));
    return;
  }
  let assigned = false;
  if (row.paid && campaignId && !campaignPending) {
    try {
      await ensureCampaignAssignment(env, row.phone_number, campaignId);
      assigned = true;
    } catch (err) {
      if (err instanceof CampaignPendingError) {
        campaignPending = true;
        pending++;
      } else {
        failed++;
        console.error('campaign assignment failed', row.phone_number, err instanceof Error ? err.message : String(err));
      }
    }
  } else if (row.paid && campaignId) pending++;
  const existing = inboxByNumber.get(row.id);
  if (existing) {
    sql.push(`UPDATE sms_inboxes SET profile_id = ${quote(profileId)}, sending = ${assigned ? 1 : existing.sending} WHERE id = ${quote(existing.id)};`);
  } else {
    sql.push(`INSERT INTO sms_inboxes (id, number_id, profile_id, enabled_at, sending) VALUES (${quote(newId())}, ${quote(row.id)}, ${quote(profileId)}, ${stamp}, ${assigned ? 1 : 0}) ON CONFLICT(number_id) DO UPDATE SET profile_id = excluded.profile_id, sending = MAX(sms_inboxes.sending, excluded.sending);`);
  }
  ready++;
  if (assigned) sending++;
  if ((index + 1) % 25 === 0) console.log(`progress ${index + 1}/${todo.length}`);
});

if (sql.length) {
  const target = staging ? ['callbay-staging', '-c', 'wrangler.staging.jsonc'] : ['callbay'];
  const file = '/tmp/opencode/texts-enable.sql';
  writeFileSync(file, sql.join('\n') + '\n');
  execFileSync('npx', ['wrangler', 'd1', 'execute', ...target, local ? '--local' : '--remote', '--file', file], { stdio: 'inherit' });
  rmSync(file, { force: true });
}
console.log(JSON.stringify({ eligible: numbers.length, provisioned: ready, sending, receiveOnly: ready - sending, campaignPending: pending, failed }));
