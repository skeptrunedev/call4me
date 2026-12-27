import { readFileSync } from 'node:fs';
import { newId, now } from '../src/server/lib/ids';
import { formatPhone } from '../src/server/lib/phone';
import { textable } from '../src/server/services/texts';

export const textsUsage = 'npm run number -- texts <number> receive|send|off [--yes] [--sender-approved] [--local|--staging]';

interface MessagingNumber {
  phone_number: string;
  messaging_profile_id?: string | null;
  features?: { sms?: { domestic_two_way?: boolean } };
  test_mode?: boolean;
}

interface Profile {
  id: string;
  enabled?: boolean;
  webhook_api_version?: string;
  webhook_url?: string | null;
  webhook_failover_url?: string | null;
  ai_assistant_id?: string | null;
  redaction_enabled?: boolean;
  redaction_level?: number;
  whitelisted_destinations?: string[];
}

// Telnyx Node SDK, src/resources/phone-numbers/messaging.ts and messaging-profiles/messaging-profiles.ts.
// GET only. Never print the provider's response: a profile can include its v1 secret.
async function assignedProfile(number: string, sending: boolean, staging: boolean, apiKey: string | undefined, fetchApi: typeof fetch) {
  if (!apiKey) throw new Error('TELNYX_API_KEY must be set');
  const config = staging ? 'wrangler.staging.jsonc' : 'wrangler.jsonc';
  const host = readFileSync(config, 'utf8').match(/"CANONICAL_HOST":\s*"([^"]+)"/)?.[1];
  if (!host) throw new Error(`no CANONICAL_HOST in ${config}`);
  const webhook = `https://${host}/webhooks/telnyx/messages`;
  async function get<T>(path: string): Promise<T> {
    const response = await fetchApi(`https://api.telnyx.com/v2${path}`, {
      method: 'GET', headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Telnyx GET ${path} returned HTTP ${response.status}`);
    const body = await response.json().catch(() => null) as { data: T } | null;
    if (!body?.data) throw new Error(`Telnyx GET ${path} returned no data`);
    return body.data;
  }
  const query = new URLSearchParams({ 'filter[phone_number]': number });
  const numbers = await get<MessagingNumber[]>(`/phone_numbers/messaging?${query}`);
  const line = numbers.find((n) => n.phone_number === number);
  if (line?.features?.sms?.domestic_two_way !== true) throw new Error('Telnyx did not confirm domestic two way SMS for this number');
  if (!line.messaging_profile_id) throw new Error('this number needs a Telnyx messaging profile');
  if (sending && line.test_mode) throw new Error('this number is in Telnyx test mode');
  const path = `/messaging_profiles/${encodeURIComponent(line.messaging_profile_id)}`;
  const profile = await get<Profile>(path);
  if (profile.id !== line.messaging_profile_id || profile.enabled !== true || profile.webhook_api_version !== '2' || profile.webhook_url !== webhook) {
    throw new Error(`the assigned Telnyx profile must be enabled with the v2 webhook ${webhook}`);
  }
  if (profile.ai_assistant_id || (profile.webhook_failover_url && profile.webhook_failover_url !== webhook)) {
    throw new Error('this profile routes messages to another service');
  }
  if (profile.redaction_enabled && profile.redaction_level !== 1) throw new Error('this profile redacts incoming messages from webhooks');
  if (sending && !profile.whitelisted_destinations?.some((country) => country === 'US' || country === '*')) {
    throw new Error('this profile does not allow sending to the US');
  }
  // STOP applies to the whole profile, including numbers outside this database.
  const page = new URLSearchParams({ 'page[size]': '2' });
  const assigned = await get<MessagingNumber[]>(`${path}/phone_numbers?${page}`);
  if (assigned.length !== 1 || assigned[0].phone_number !== number) throw new Error('use a dedicated Telnyx messaging profile for this number');
  return profile.id;
}

export async function configureTexts(db: D1Database, args: string[], flags: Set<string>, apiKey?: string, fetchApi = fetch): Promise<string> {
  const [target, mode] = args;
  const number = textable(target ?? '');
  const sending = mode === 'send';
  const apply = flags.has('--yes');
  if (args.length !== 2 || !number || !['receive', 'send', 'off'].includes(mode) ||
      (flags.has('--local') && flags.has('--staging')) || (!sending && flags.has('--sender-approved')) ||
      [...flags].some((f) => !['--local', '--staging', '--yes', '--sender-approved'].includes(f))) {
    throw new Error(`usage: ${textsUsage}`);
  }
  if (sending && apply && !flags.has('--sender-approved')) throw new Error('only pass --sender-approved after confirming carrier approval for this sender and use case');

  // The IN predicate matches the numbers_held partial index. Recheck eligibility and ownership
  // in the write, since a number can move, be shared or be given up during the carrier reads.
  const eligible = `phone_number = ? AND country = 'US' AND number_type = 'local' AND included = 0 AND shared = 0 AND status = 'active'`;
  const row = await db.prepare(`SELECT id, account_id FROM numbers WHERE status IN ('pending', 'active') AND ${eligible}`)
    .bind(number).first<{ id: string; account_id: string }>();
  if (!row) throw new Error('texts require an active, paid, unshared US local number');
  const inbox = await db.prepare('SELECT id, profile_id FROM sms_inboxes WHERE number_id = ?').bind(row.id).first<{ id: string; profile_id: string }>();
  const assignment = `FROM numbers WHERE id = ? AND account_id = ? AND ${eligible}`;
  const owner = [row.id, row.account_id, number];
  const label = formatPhone(number);
  if (mode === 'off') {
    if (!inbox) return `texts are already off for ${label}`;
    if (!apply) return `would permanently delete the inbox and all its texts for ${label}. use --yes to delete, or receive to keep history and turn off sending`;
    console.warn(`permanently deleting the inbox and all its texts for ${label}`);
    const deleted = await db.prepare(`DELETE FROM sms_inboxes WHERE id = ? AND number_id = (SELECT id ${assignment})`).bind(inbox.id, ...owner).run();
    if (!deleted.meta.changes) throw new Error('the number or inbox changed. nothing deleted');
    return `deleted the inbox and texts for ${label}. Telnyx settings are unchanged`;
  }

  const account = await db.prepare('SELECT zdr FROM accounts WHERE id = ?').bind(row.account_id).first<{ zdr: number }>();
  if (account?.zdr !== 0) throw new Error('text inboxes are unavailable with zero data retention');
  const profile = await assignedProfile(number, sending, flags.has('--staging'), apiKey, fetchApi);
  if (inbox && inbox.profile_id !== profile) throw new Error('the assigned profile differs from the existing inbox. check the Telnyx assignment');
  if (!inbox && await db.prepare('SELECT 1 FROM sms_inboxes WHERE profile_id = ?').bind(profile).first()) {
    throw new Error('this Telnyx profile already belongs to another inbox');
  }
  const action = sending ? 'send and receive texts' : 'receive texts only';
  if (!apply) return `would let ${label} ${action}. use --yes${sending ? ' --sender-approved only after confirming carrier approval for this sender and use case' : ' to apply'}`;

  const provisionable = `${assignment} AND EXISTS (SELECT 1 FROM accounts WHERE id = ? AND zdr = 0)`;
  const result = inbox
    ? await db.prepare(`UPDATE sms_inboxes SET sending = ? WHERE id = ? AND profile_id = ? AND number_id = (SELECT id ${provisionable})`)
      .bind(Number(sending), inbox.id, profile, ...owner, row.account_id).run()
    : await db.prepare(`INSERT INTO sms_inboxes (id, number_id, profile_id, enabled_at, sending)
        SELECT ?, id, ?, ?, ? ${provisionable}`)
      .bind(newId(), profile, now(), Number(sending), ...owner, row.account_id).run();
  if (!result.meta.changes) throw new Error('the number or inbox changed. no settings updated');
  return `${label} can now ${action}`;
}
