/**
 * Keep First Orion Business Registration in step with our active US numbers.
 *
 * First Orion feeds T-Mobile's caller reputation (Scam Likely / potential spam tagging), and its
 * terms require us to remove numbers we no longer own. The portal changes by hand as customers
 * buy and release numbers, so this runs on the 15-minute cron: read our active US numbers from
 * D1 (plus the few Skeptrune LLC numbers that aren't in D1), read First Orion's registered list,
 * then add the missing numbers as Multi-Use Line (`OB`) and delete the stale ones.
 *
 * The Business Registration API is only on contracted accounts. Unset credentials skip the sync
 * silently; set FIRST_ORION_API_KEY and FIRST_ORION_SECRET_KEY with `wrangler secret put`. The
 * business id and the extra numbers to keep registered live in wrangler.jsonc vars.
 */
const API = 'https://api.firstorion.com';
/** First Orion call purpose code for Multi-Use Line. */
const CALL_PURPOSE_CODE = 'OB';
/** First Orion's list page maximum, and the create request maximum. */
const PAGE_LIMIT = 1024;
const WRITE_CHUNK = 500;

interface FirstOrionPhone {
  phoneNumber?: string;
  status?: string;
}

export interface FirstOrionSyncResult {
  added: number;
  removed: number;
  rejected: number;
  skipped?: boolean;
}

function normalizeNumber(value: string | undefined): string | null {
  if (!value) return null;
  const number = value.trim();
  return /^\+[1-9]\d{1,14}$/.test(number) ? number : null;
}

async function accessToken(apiKey: string, secretKey: string): Promise<string> {
  const res = await fetch(`${API}/v1/auth`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'x-secret-key': secretKey, 'x-service': 'auth', accept: 'application/json', 'content-type': 'application/json' },
  });
  if (!res.ok) throw new Error(`First Orion auth failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as { token?: string };
  if (!data.token) throw new Error('First Orion auth failed: no token in response');
  return data.token;
}

async function listNumbers(token: string, businessId: string): Promise<FirstOrionPhone[]> {
  const numbers: FirstOrionPhone[] = [];
  let pageHash = '';
  for (let page = 0; page < 100; page++) {
    const url = new URL(`${API}/exchange/v1/businesses/${encodeURIComponent(businessId)}/phone-numbers`);
    url.searchParams.set('limit', String(PAGE_LIMIT));
    if (pageHash) url.searchParams.set('pageHash', pageHash);
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
    if (!res.ok) throw new Error(`First Orion list failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as { body?: FirstOrionPhone[]; info?: { nextPage?: string } };
    numbers.push(...(data.body ?? []));
    const next = data.info?.nextPage?.trim();
    if (!next || next === pageHash) break;
    pageHash = next;
  }
  return numbers;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function syncFirstOrionNumbers(opts: {
  db: D1Database;
  apiKey?: string;
  secretKey?: string;
  businessId?: string;
  extraNumbers?: string;
}): Promise<FirstOrionSyncResult> {
  if (!opts.apiKey || !opts.secretKey || !opts.businessId) return { added: 0, removed: 0, rejected: 0, skipped: true };

  const { results } = await opts.db.prepare(`SELECT phone_number FROM numbers WHERE country = 'US' AND status = 'active'`).all<{ phone_number: string }>();
  const desired = new Set<string>();
  for (const row of results) {
    const number = normalizeNumber(row.phone_number);
    if (number) desired.add(number);
  }
  for (const raw of (opts.extraNumbers ?? '').split(',')) {
    const number = normalizeNumber(raw);
    if (number) desired.add(number);
  }
  // A broken query must never read as "we own nothing" and wipe the registration.
  if (desired.size === 0) return { added: 0, removed: 0, rejected: 0, skipped: true };

  const token = await accessToken(opts.apiKey, opts.secretKey);
  const registered = new Set<string>();
  for (const row of await listNumbers(token, opts.businessId)) {
    const number = normalizeNumber(row.phoneNumber);
    if (number) registered.add(number);
  }

  const toAdd = [...desired].filter((number) => !registered.has(number)).sort();
  const toRemove = [...registered].filter((number) => !desired.has(number)).sort();
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' };

  let removed = 0;
  for (const batch of chunks(toRemove, WRITE_CHUNK)) {
    const res = await fetch(`${API}/exchange/v1/businesses/${encodeURIComponent(opts.businessId)}/phone-numbers/DELETE`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phoneNumbers: batch }),
    });
    if (!res.ok) throw new Error(`First Orion delete failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    removed += batch.length;
  }

  let added = 0;
  let rejected = 0;
  for (const batch of chunks(toAdd, WRITE_CHUNK)) {
    const res = await fetch(`${API}/exchange/v1/businesses/${encodeURIComponent(opts.businessId)}/phone-numbers`, {
      method: 'POST',
      headers,
      body: JSON.stringify(batch.map((phoneNumber) => ({ phoneNumber, callPurposeCode: CALL_PURPOSE_CODE }))),
    });
    if (!res.ok) throw new Error(`First Orion add failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json().catch(() => ({}))) as { body?: { phoneNumbers?: unknown[]; rejectedPhoneNumbers?: { phoneNumber?: string; rejectionReason?: string }[] } };
    const rejectedNumbers = data.body?.rejectedPhoneNumbers ?? [];
    added += data.body?.phoneNumbers?.length ?? Math.max(0, batch.length - rejectedNumbers.length);
    rejected += rejectedNumbers.length;
    if (rejectedNumbers.length) console.warn('first orion rejected numbers', JSON.stringify(rejectedNumbers.slice(0, 20)));
  }

  return { added, removed, rejected };
}
