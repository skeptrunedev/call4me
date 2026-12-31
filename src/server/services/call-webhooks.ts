import { newId, now } from '../lib/ids';
import { hmacHex, sealKey, sha256Hex, unsealKey } from '../lib/keys';
import { MAX_WEBHOOKS, webhookEventsInput, webhookInput, webhookUrl, type CallEvent, type Webhook } from '../lib/webhook-schema';
import type { CallRow } from './call-store';
import { recordEvent } from './events';

export class WebhookError extends Error {
  constructor(message: string, public status: 400 | 404 | 409 | 429 = 400) {
    super(message);
  }
}

type Destination = { id: string; url_sealed: string; account_id?: string | null };
type Subscription = Destination & {
  events: string;
  last_attempt_at: number | null;
  last_event: string;
  last_status: number | null;
  retry_at: number | null;
};
type Delivery = Pick<CallRow, 'status' | 'direction'> & {
  id: string;
  event: CallEvent;
  occurred_at: number;
  call_id: string;
  question_id: string | null;
  attempts: number;
};

const iso = (at: number) => new Date(at).toISOString();
const missing = () => new WebhookError('no such webhook', 404);

// A new endpoint always has a new id and signing key, even for a previously used URL.
export const signingSecret = (env: Env, id: string) => hmacHex(env.BETTER_AUTH_SECRET, 'call4me webhook signing v1:' + id);

async function destination(env: Env, row: Destination) {
  const url = await unsealKey(env.BETTER_AUTH_SECRET, row.url_sealed);
  // After a secret change, keep an unreadable subscription visible for removal.
  return url ? webhookUrl(url) : null;
}

async function view(env: Env, row: Subscription): Promise<Webhook> {
  return {
    id: row.id,
    url: await destination(env, row),
    events: JSON.parse(row.events),
    last_attempt: row.last_attempt_at === null ? null : {
      at: iso(row.last_attempt_at),
      event: row.last_event,
      status: row.last_status,
      retry_at: row.retry_at === null ? null : iso(row.retry_at),
    },
  };
}

export function callWebhooks(env: Env, accountId: string) {
  const db = env.DB;
  return {
    async list() {
      const { results } = await db.prepare('SELECT * FROM call_webhooks WHERE account_id = ? ORDER BY created_at DESC').bind(accountId).all<Subscription>();
      return Promise.all(results.map((row) => view(env, row)));
    },

    async create(input: unknown) {
      const parsed = webhookInput.safeParse(input);
      if (!parsed.success) {
        if (parsed.error.issues.some((i) => i.path[0] === 'url')) throw new WebhookError('enter a public HTTPS URL without credentials, a custom port or a fragment.');
        throw new WebhookError('choose at least one valid event. list each event once.');
      }
      const url = webhookUrl(parsed.data.url)!;
      const id = 'wh_' + newId();
      const [sealed, hash, secret] = await Promise.all([sealKey(env.BETTER_AUTH_SECRET, url), sha256Hex(url), signingSecret(env, id)]);
      const row = await db.prepare(
        `INSERT INTO call_webhooks (id, account_id, url_sealed, url_hash, events, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE (SELECT COUNT(*) FROM call_webhooks WHERE account_id = ?2) < ${MAX_WEBHOOKS}
         ON CONFLICT(account_id, url_hash) DO NOTHING RETURNING *`,
      ).bind(id, accountId, sealed, hash, JSON.stringify(parsed.data.events), now()).first<Subscription>();
      if (!row) throw new WebhookError(`use a different URL or edit an existing webhook. you can have up to ${MAX_WEBHOOKS}.`, 409);
      await recordEvent(env, { accountId, name: 'webhook_created', surface: 'web', props: { events: parsed.data.events.length } });
      return { ...await view(env, row), signing_secret: secret };
    },

    async update(id: string, input: unknown) {
      const parsed = webhookEventsInput.safeParse(input);
      if (!parsed.success) throw new WebhookError('choose at least one valid event. list each event once. to change the URL, add a new webhook.');
      const row = await db.prepare(
        `UPDATE call_webhooks SET events = ?1, retry_at = CASE WHEN last_event IN (SELECT value FROM json_each(?1)) THEN retry_at END
         WHERE id = ?2 AND account_id = ?3 RETURNING *`,
      ).bind(JSON.stringify(parsed.data.events), id, accountId).first<Subscription>();
      if (!row) throw missing();
      await recordEvent(env, { accountId, name: 'webhook_updated', surface: 'web', props: { events: parsed.data.events.length, webhook_id: id } });
      return view(env, row);
    },

    async remove(id: string) {
      const result = await db.prepare('DELETE FROM call_webhooks WHERE id = ? AND account_id = ?').bind(id, accountId).run();
      if (!result.meta.changes) throw missing();
      await recordEvent(env, { accountId, name: 'webhook_removed', surface: 'web', props: { webhook_id: id } });
    },

    /** Send a signed ping, never a previous call or a real customer payload. */
    async test(id: string) {
      const at = now();
      const row = await db.prepare(
        'UPDATE call_webhooks SET tested_at = ?1 WHERE id = ?2 AND account_id = ?3 AND (tested_at IS NULL OR tested_at <= ?1 - 30000) RETURNING id, url_sealed',
      ).bind(at, id, accountId).first<Destination>();
      if (!row) {
        if (!(await db.prepare('SELECT id FROM call_webhooks WHERE id = ? AND account_id = ?').bind(id, accountId).first())) throw missing();
        throw new WebhookError('wait 30 seconds between test deliveries.', 429);
      }
      const status = await post(env, row, JSON.stringify({ id: 'evt_' + newId(), type: 'webhook.test', occurred_at: iso(at) }));
      await record(db, id, 'webhook.test', at, status, null).run();
      await recordEvent(env, { accountId, name: 'webhook_tested', surface: 'web', props: { webhook_id: id, ok: status !== null && status >= 200 && status < 300, status: status ?? 0 } });
      return status;
    },
  };
}

/** Only a status comes back. A URL, response body or fetch error can contain secrets. */
async function post(env: Env, to: Destination, body: string): Promise<number | null> {
  try {
    const url = await destination(env, to);
    if (!url) {
      console.warn('unreadable webhook destination', to.id);
      return null;
    }
    const timestamp = String(Math.floor(now() / 1000));
    const signature = await hmacHex(await signingSecret(env, to.id), timestamp + '.' + body);
    const response = await fetch(url, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', 'call4me-timestamp': timestamp, 'call4me-signature': signature },
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    // A successful acknowledgement stands even if its body was cut short.
    await response.body?.cancel().catch(() => {});
    return response.status;
  } catch {
    return null;
  }
}

function record(db: D1Database, id: string, event: string, at: number, status: number | null, retry: number | null) {
  return db.prepare(
    `UPDATE call_webhooks SET last_event = ?1, last_attempt_at = ?2, last_status = ?3, retry_at = ?4
     WHERE id = ?5 AND (last_attempt_at IS NULL OR last_attempt_at <= ?2)
       AND (?1 = 'webhook.test' OR ?1 IN (SELECT value FROM json_each(events)))`,
  ).bind(event, at, status, retry, id);
}

const RETRY_MINUTES = [1, 5, 15, 30];
const LEASE_MS = 60_000;

/** Claim and check ownership together, just before sending. Unsubscribing deletes queued work. */
async function deliver(env: Env, id: string, at: number) {
  const db = env.DB;
  const [claim, target] = await db.batch([
    db.prepare('UPDATE call_webhook_deliveries SET next_at = ?, attempts = attempts + 1 WHERE id = ? AND next_at <= ? RETURNING *').bind(at + LEASE_MS, id, at),
    db.prepare(
      `SELECT w.id, w.url_sealed, w.account_id FROM call_webhook_deliveries d
       JOIN call_webhooks w ON w.id = d.webhook_id JOIN calls c ON c.id = d.call_id
       WHERE d.id = ? AND c.account_id = w.account_id AND c.purged_at IS NULL AND c.delete_requested_at IS NULL`,
    ).bind(id),
  ]);
  const d = claim.results[0] as Delivery | undefined;
  if (!d) return;
  const to = target.results[0] as Destination | undefined;
  const remove = db.prepare('DELETE FROM call_webhook_deliveries WHERE id = ? AND attempts = ?').bind(id, d.attempts);
  if (!to) {
    await remove.run();
    return;
  }
  const body = JSON.stringify({
    id, type: d.event, occurred_at: iso(d.occurred_at), call_id: d.call_id,
    direction: d.direction, status: d.status, question_id: d.question_id ?? undefined,
  });
  const status = await post(env, to, body);
  const ok = status !== null && status >= 200 && status < 300;
  const delay = RETRY_MINUTES[d.attempts - 1];
  const retry = ok || !delay ? null : at + delay * 60_000;
  await db.batch([
    record(db, to.id, d.event, at, status, retry),
    retry === null ? remove : db.prepare('UPDATE call_webhook_deliveries SET next_at = ? WHERE id = ? AND attempts = ?').bind(retry, id, d.attempts),
  ]);
  if (!ok) console.warn('webhook delivery failed', id, d.event, status, d.attempts);
  if (!ok || retry === null) {
    await recordEvent(env, {
      accountId: to.account_id ?? null,
      name: ok ? 'webhook_delivered' : 'webhook_delivery_failed',
      surface: 'webhook',
      props: { event: d.event, ok, status: status ?? 0, attempts: d.attempts, final: retry === null },
    });
  }
}

/** Carrier notifications can drain one call immediately. The minute cron also
 * picks up questions, noncarrier transitions, abandoned claims and retries. */
export async function deliverCallWebhooks(env: Env, callId?: string, at?: number) {
  const due = at ?? now();
  const { results } = await (callId
    ? env.DB.prepare('SELECT id FROM call_webhook_deliveries WHERE call_id = ? AND next_at <= ? ORDER BY occurred_at, id LIMIT 20').bind(callId, due)
    : env.DB.prepare('SELECT id FROM call_webhook_deliveries WHERE next_at <= ? ORDER BY next_at, occurred_at, id LIMIT 60').bind(due)
  ).all<{ id: string }>();
  // Lease each group when it starts. Earlier groups can spend seconds waiting on slow receivers.
  for (let i = 0; i < results.length; i += 5) {
    await Promise.all(results.slice(i, i + 5).map(({ id }) => deliver(env, id, at ?? now())));
  }
}
