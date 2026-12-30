import { newId, now } from '../lib/ids';
import { ACCOUNT_PAID_FOR_TEXTS, TEXT_NUMBER_ELIGIBLE } from '../lib/text-eligibility';

const API = 'https://api.telnyx.com/v2';

/** Telnyx's own opt-out and opt-in keywords, matching scripts/messaging-registration.mjs and services/texts.ts. */
const REPLIES = {
  stop: {
    keywords: ['STOP', 'STOPALL', 'STOP ALL', 'END', 'CANCEL', 'UNSUBSCRIBE', 'QUIT', 'REVOKE', 'OPT OUT', 'OPTOUT', 'OPT-OUT'],
    text: "call4me: you're opted out and won't get more texts from this number. Reply START to opt back in.",
  },
  start: {
    keywords: ['START', 'UNSTOP'],
    text: "call4me: you're opted back in to texts from this number. Message frequency varies. Message and data rates may apply. Reply HELP for help, STOP to opt out.",
  },
} as const;

type ProvisionEnv = Pick<Env, 'DB' | 'TELNYX_API_KEY' | 'CANONICAL_HOST' | 'TEXT_CAMPAIGN_ID'>;

interface MessagingNumber {
  phone_number: string;
  messaging_profile_id?: string | null;
  features?: { sms?: { domestic_two_way?: boolean } };
  test_mode?: boolean;
}

interface Profile {
  id: string;
  name?: string;
  created_at?: string;
  enabled?: boolean;
  webhook_api_version?: string;
  webhook_url?: string | null;
  webhook_failover_url?: string | null;
  ai_assistant_id?: string | null;
  redaction_enabled?: boolean;
  redaction_level?: number;
  whitelisted_destinations?: string[];
}

interface AutorespRule {
  id?: string;
  op?: string;
  country_code?: string;
}

interface Assignment {
  phoneNumber?: string;
  campaignId?: string;
  telnyxCampaignId?: string;
  assignmentStatus?: string;
}

interface TelnyxFailure extends Error {
  status?: number;
  detail?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Telnyx allows 10 requests per second; reserve evenly spaced slots across concurrent callers. */
let nextSlot = 0;

/** Telnyx errors carry a monetary/tax detail; keep the message short and never log profile credentials. */
async function tx<T>(env: ProvisionEnv, method: string, path: string, body?: unknown): Promise<T> {
  if (!env.TELNYX_API_KEY) throw new Error('TELNYX_API_KEY must be set');
  for (let attempt = 0; ; attempt++) {
    const now = Date.now();
    const slot = Math.max(now, nextSlot);
    nextSlot = slot + 110;
    if (slot > now) await sleep(slot - now);
    const res = await fetch(API + path, {
      method,
      headers: { authorization: `Bearer ${env.TELNYX_API_KEY}`, 'content-type': 'application/json', accept: 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const raw = await res.text();
    if (res.status === 429 && attempt < 5) {
      const reset = Number(res.headers.get('x-ratelimit-reset') ?? res.headers.get('retry-after') ?? 1);
      await sleep(Math.max(750, (Number.isFinite(reset) ? reset : 1) * 1000) + attempt * 500 + Math.random() * 150);
      continue;
    }
    let payload: { data?: T; errors?: { title?: string; detail?: string }[] } = {};
    try { payload = raw ? JSON.parse(raw) : {}; } catch { /* leave empty; status decides */ }
    if (!res.ok) {
      const detail = payload.errors?.map((e) => e.detail ?? e.title).filter(Boolean).join('; ') || raw.slice(0, 300);
      const error = new Error(`Telnyx ${method} ${path}: HTTP ${res.status} ${detail}`) as TelnyxFailure;
      error.status = res.status;
      error.detail = detail;
      throw error;
    }
    return (payload.data !== undefined ? payload.data : payload) as T;
  }
}

const webhookFor = (env: ProvisionEnv) => `https://${env.CANONICAL_HOST}/webhooks/telnyx/messages`;

async function numberMessaging(env: ProvisionEnv, number: string): Promise<MessagingNumber> {
  return tx<MessagingNumber>(env, 'GET', `/phone_numbers/${encodeURIComponent(number)}/messaging`);
}

async function profile(env: ProvisionEnv, id: string): Promise<Profile> {
  return tx<Profile>(env, 'GET', `/messaging_profiles/${encodeURIComponent(id)}`);
}

async function profileNumbers(env: ProvisionEnv, id: string): Promise<MessagingNumber[]> {
  return tx<MessagingNumber[]>(env, 'GET', `/messaging_profiles/${encodeURIComponent(id)}/phone_numbers?page%5Bsize%5D=2`);
}

const profileName = (number: string) => `call4me inbox ${number.slice(1)}`;

/** The settings a number's own profile needs, whatever numbers are on it. */
const dedicatedSettings = (env: ProvisionEnv, p: Profile) =>
  p.enabled === true && p.webhook_api_version === '2' && p.webhook_url === webhookFor(env)
  && !p.ai_assistant_id && (!p.webhook_failover_url || p.webhook_failover_url === webhookFor(env))
  && !(p.redaction_enabled && p.redaction_level !== 1)
  && p.whitelisted_destinations?.some((country) => country === 'US' || country === '*') === true;

async function validDedicatedProfile(env: ProvisionEnv, number: string, id: string): Promise<boolean> {
  try {
    const [p, numbers] = await Promise.all([profile(env, id), profileNumbers(env, id)]);
    return p.id === id && dedicatedSettings(env, p) && numbers.length === 1 && numbers[0].phone_number === number;
  } catch (err) {
    if ((err as TelnyxFailure).status === 404) return false;
    throw err;
  }
}

async function createProfile(env: ProvisionEnv, number: string): Promise<string> {
  const created = await tx<Profile>(env, 'POST', '/messaging_profiles', {
    name: profileName(number),
    whitelisted_destinations: ['US'],
    enabled: true,
    webhook_url: webhookFor(env),
    webhook_api_version: '2',
  });
  if (!created?.id) throw new Error(`Telnyx created no messaging profile for ${number}`);
  return created.id;
}

async function ensureReplies(env: ProvisionEnv, profileId: string): Promise<void> {
  const existing = await tx<AutorespRule[]>(env, 'GET', `/messaging_profiles/${encodeURIComponent(profileId)}/autoresp_configs`) ?? [];
  for (const op of ['stop', 'start'] as const) {
    if (existing.some((rule) => rule.op === op && rule.country_code === 'US')) continue;
    await tx(env, 'POST', `/messaging_profiles/${encodeURIComponent(profileId)}/autoresp_configs`, {
      op,
      keywords: REPLIES[op].keywords,
      resp_text: REPLIES[op].text,
      country_code: 'US',
    });
  }
}

/**
 * A profile named for `number` with no number on it, left by an earlier attempt whose assignment
 * failed, to assign instead of creating another. Each retry used to create a new one: a number
 * Telnyx refused messaging on (HTTP 409 "Could not enable messaging on the number", Dec 30, 2026)
 * collected 66 empty profiles in a day, one per 15 minute run. The oldest usable one is kept and
 * the other empty ones are deleted.
 */
async function leftoverProfile(env: ProvisionEnv, number: string): Promise<string | null> {
  const name = profileName(number);
  const query = new URLSearchParams({ 'filter[name]': name, 'page[size]': '250' });
  const named = (await tx<Profile[]>(env, 'GET', `/messaging_profiles?${query}`) ?? []).filter((p) => p.name === name);
  const empty: Profile[] = [];
  for (const p of named) if (!(await profileNumbers(env, p.id)).length) empty.push(p);
  empty.sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''));
  const keep = empty.find((p) => dedicatedSettings(env, p)) ?? null;
  for (const p of empty) {
    if (p === keep) continue;
    await tx(env, 'DELETE', `/messaging_profiles/${encodeURIComponent(p.id)}`)
      .catch((err) => console.warn('leftover text profile not deleted', p.id, err instanceof Error ? err.message : String(err)));
  }
  return keep?.id ?? null;
}

async function assignProfile(env: ProvisionEnv, number: string, profileId: string): Promise<void> {
  await tx(env, 'PATCH', `/phone_numbers/${encodeURIComponent(number)}/messaging`, { messaging_profile_id: profileId });
}

/** Give a US local number its own messaging profile, webhook, and STOP/START confirmations. Idempotent. */
export async function ensureTextProfile(env: ProvisionEnv, number: string): Promise<string> {
  const line = await numberMessaging(env, number);
  if (line.phone_number !== number) throw new Error(`Telnyx returned ${line.phone_number} for ${number}`);
  if (line.features?.sms?.domestic_two_way !== true) throw new Error(`${number} does not have domestic two-way SMS`);
  if (line.test_mode) throw new Error(`${number} is in Telnyx test mode`);
  let profileId = typeof line.messaging_profile_id === 'string' && line.messaging_profile_id.trim() ? line.messaging_profile_id : null;
  if (!profileId || !(await validDedicatedProfile(env, number, profileId))) {
    profileId = (await leftoverProfile(env, number)) ?? (await createProfile(env, number));
    await assignProfile(env, number, profileId);
  }
  await ensureReplies(env, profileId);
  return profileId;
}

export class CampaignPendingError extends Error {}

/** Assign the number to our approved campaign. Already-assigned is a success; pending campaign throws CampaignPendingError. */
export async function ensureCampaignAssignment(env: ProvisionEnv, number: string, campaignId = env.TEXT_CAMPAIGN_ID): Promise<{ status: string }> {
  if (!campaignId) throw new Error('TEXT_CAMPAIGN_ID must be set');
  const query = new URLSearchParams({ 'filter[phoneNumber]': number });
  const listed = await tx<{ records?: Assignment[] }>(env, 'GET', `/10dlc/phone_number_campaigns?${query}`);
  const records = listed?.records ?? [];
  const current = records.find((r) => r.campaignId === campaignId || r.telnyxCampaignId === campaignId);
  if (current && current.assignmentStatus !== 'FAILED_ASSIGNMENT' && current.assignmentStatus !== 'PENDING_UNASSIGNMENT') {
    return { status: current.assignmentStatus ?? 'ASSIGNED' };
  }
  if (records.some((r) => r.assignmentStatus !== 'FAILED_ASSIGNMENT' && r.assignmentStatus !== 'PENDING_UNASSIGNMENT')) {
    throw new Error(`${number} is already assigned to another 10DLC campaign`);
  }
  try {
    const assigned = await tx<Assignment>(env, 'POST', '/10dlc/phone_number_campaigns', { campaignId, phoneNumber: number });
    if (!assigned?.assignmentStatus && !assigned?.campaignId) throw new Error(`Telnyx returned no assignment for ${number}`);
    return { status: assigned.assignmentStatus ?? 'ASSIGNED' };
  } catch (err) {
    const e = err as TelnyxFailure;
    if (e.status === 400 && /still pending|not been approved|not approved/i.test(e.detail ?? e.message)) throw new CampaignPendingError(e.message);
    throw err;
  }
}

async function upsertInbox(db: D1Database, numberId: string, profileId: string, assigned: boolean): Promise<{ id: string; sending: number }> {
  const existing = await db.prepare('SELECT id, profile_id, sending FROM sms_inboxes WHERE number_id = ?').bind(numberId)
    .first<{ id: string; profile_id: string; sending: number }>();
  if (existing) {
    const sending = existing.sending ? 1 : Number(assigned);
    await db.prepare('UPDATE sms_inboxes SET profile_id = ?, sending = ? WHERE id = ?').bind(profileId, sending, existing.id).run();
    return { id: existing.id, sending };
  }
  const id = newId();
  await db.prepare(`INSERT INTO sms_inboxes (id, number_id, profile_id, enabled_at, sending) VALUES (?, ?, ?, ?, ?)`)
    .bind(id, numberId, profileId, now(), Number(assigned)).run();
  return { id, sending: Number(assigned) };
}

export interface ProvisionResult {
  number: string;
  numberId: string;
  profileId: string;
  inboxId: string;
  sending: boolean;
  paid: boolean;
  campaignStatus?: string;
  error?: string;
}

/** Provision one eligible number: dedicated profile, opt-out confirmations, campaign assignment, and inbox. */
export async function provisionTextNumber(env: ProvisionEnv, row: { id: string; phone_number: string }, campaignId = env.TEXT_CAMPAIGN_ID): Promise<ProvisionResult> {
  const profileId = await ensureTextProfile(env, row.phone_number);
  const payment = await env.DB.prepare(`SELECT ${ACCOUNT_PAID_FOR_TEXTS} AS paid
    FROM numbers n JOIN accounts a ON a.id = n.account_id WHERE n.id = ?`).bind(row.id).first<{ paid: number }>();
  const paid = Boolean(payment?.paid);
  let assigned = false;
  let campaignStatus: string | undefined;
  let error: string | undefined;
  if (!paid) {
    campaignStatus = 'no payment';
  } else if (campaignId) {
    try {
      const result = await ensureCampaignAssignment(env, row.phone_number, campaignId);
      assigned = true;
      campaignStatus = result.status;
    } catch (err) {
      if (err instanceof CampaignPendingError) campaignStatus = 'campaign pending';
      else {
        error = err instanceof Error ? err.message : String(err);
        campaignStatus = 'assignment failed';
      }
    }
  } else {
    campaignStatus = 'no campaign configured';
  }
  const inbox = await upsertInbox(env.DB, row.id, profileId, assigned);
  return { number: row.phone_number, numberId: row.id, profileId, inboxId: inbox.id, sending: !!inbox.sending, paid, campaignStatus, error };
}

async function campaignReady(env: ProvisionEnv, campaignId: string): Promise<boolean> {
  try {
    const campaign = await tx<{ campaignStatus?: string }>(env, 'GET', `/10dlc/campaign/${encodeURIComponent(campaignId)}`);
    return campaign.campaignStatus === 'MNO_ACCEPTED' || campaign.campaignStatus === 'MNO_PROVISIONED';
  } catch (err) {
    console.error('text campaign status check failed', err instanceof Error ? err.message : String(err));
    return false;
  }
}

/** Every 15 minutes, provision a small batch of eligible numbers that are new or not sending yet. */
export async function reconcileTextNumbers(env: ProvisionEnv, limit = 25): Promise<{ checked: number; enabled: number; failed: number }> {
  if (!env.TELNYX_API_KEY || !env.TEXT_CAMPAIGN_ID) return { checked: 0, enabled: 0, failed: 0 };
  const ready = await campaignReady(env, env.TEXT_CAMPAIGN_ID);
  const { results } = await env.DB.prepare(`SELECT n.id, n.phone_number
    FROM numbers n JOIN accounts a ON a.id = n.account_id
    LEFT JOIN sms_inboxes i ON i.number_id = n.id
    WHERE ${TEXT_NUMBER_ELIGIBLE} AND (i.id IS NULL${ready ? ` OR (i.sending = 0 AND ${ACCOUNT_PAID_FOR_TEXTS})` : ''})
    ORDER BY CASE WHEN i.id IS NULL THEN 0 ELSE 1 END, n.created_at ASC LIMIT ?`).bind(limit).all<{ id: string; phone_number: string }>();
  let enabled = 0;
  let failed = 0;
  for (const row of results) {
    try {
      const result = await provisionTextNumber(env, row, ready ? env.TEXT_CAMPAIGN_ID : undefined);
      if (result.sending) enabled++;
      if (result.error) {
        failed++;
        console.error('text provisioning assignment failed', row.phone_number, result.error);
      }
    } catch (err) {
      failed++;
      console.error('text provisioning failed', row.phone_number, err instanceof Error ? err.message : String(err));
    }
  }
  return { checked: results.length, enabled, failed };
}
