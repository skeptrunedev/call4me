import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { z } from 'zod';
import { now } from '../lib/ids';
import { sealKey, sha256Hex, unsealKey } from '../lib/keys';
import { checkDialable } from '../lib/phone';
import { telnyx, TelnyxError } from '../lib/telnyx';
import { DAILY_LIMIT, RECIPIENT_LIMIT, TEXT_LIMIT, TEXT_PERMISSION, type listTextsInput, type textOutput } from '../lib/text-schema';
import { IDEMPOTENCY_KEY_MAX } from '../lib/idempotency';

const PAGE_SIZE = 30;

export class TextError extends Error {
  constructor(message: string, public status: 400 | 403 | 404 | 409 | 429 = 400) {
    super(message);
  }
}

export type Inbox = { id: string; phone_number: string; sending: number };
type Sender = Inbox & { profile_id: string };
type Thread = { id: string; peer: string; blocked: number };
type Status = z.infer<typeof textOutput>['status'];
type Stored = { seq: number; body_sealed: string; status: Status; created_at: number };
type Message = Omit<Stored, 'body_sealed'> & { body: string | null };
export type TextDraft = { to: string; text: string };
export type TextPage = {
  inboxes: Inbox[];
  inbox?: Inbox;
  thread?: Thread;
  recent: (Thread & Message)[];
  history: Message[];
  older?: string;
};

// Provisioning belongs to this assignment only. Never route a text according to
// who most recently called the sender, even for an inbound reply to a call.
const ACTIVE = `FROM sms_inboxes i JOIN numbers n ON n.id = i.number_id JOIN accounts a ON a.id = n.account_id
  WHERE n.status = 'active' AND n.shared = 0 AND n.included = 0 AND n.country = 'US'
  AND n.number_type = 'local' AND a.zdr = 0`;

export async function textInboxes(db: D1Database, accountId: string): Promise<Inbox[]> {
  const { results } = await db.prepare(`SELECT i.id, n.phone_number, i.sending ${ACTIVE} AND n.account_id = ? ORDER BY i.enabled_at, i.id`)
    .bind(accountId).all<Inbox>();
  return results;
}

const missing = () => new TextError('this text inbox or conversation is unavailable.', 404);

async function openMessage(env: Env, row: Stored): Promise<Message> {
  const { seq, created_at, status } = row;
  return {
    seq, created_at, body: await unsealKey(env.BETTER_AUTH_SECRET, row.body_sealed),
    status: status === 'submitting' && created_at < now() - 60_000 ? 'unconfirmed' : status,
  };
}

export async function textPage(env: Env, accountId: string, id?: string, conversation?: string, before?: string): Promise<TextPage> {
  const db = env.DB;
  const inboxes = await textInboxes(db, accountId);
  const inbox = id ? inboxes.find((line) => line.id === id) : inboxes[0];
  if (!inbox) {
    if (id || conversation) throw missing();
    return { inboxes, recent: [], history: [] };
  }
  const cursor = before && /^(\d{1,15})\.(\d{1,15})$/.exec(before);
  const at = cursor ? Number(cursor[1]) : Number.MAX_SAFE_INTEGER;
  const seq = cursor ? Number(cursor[2]) : Number.MAX_SAFE_INTEGER;
  const page = (rows: Stored[]) => rows.length > PAGE_SIZE ? `${rows[PAGE_SIZE - 1].created_at}.${rows[PAGE_SIZE - 1].seq}` : undefined;
  if (conversation) {
    const thread = await db.prepare('SELECT id, peer, blocked FROM sms_threads WHERE inbox_id = ? AND id = ?')
      .bind(inbox.id, conversation).first<Thread>();
    if (!thread) throw missing();
    const { results } = await db.prepare(`SELECT seq, created_at, status, body_sealed FROM sms_messages
      WHERE inbox_id = ? AND peer = ? AND (created_at, seq) < (?, ?) ORDER BY created_at DESC, seq DESC LIMIT ?`)
      .bind(inbox.id, thread.peer, at, seq, PAGE_SIZE + 1).all<Stored>();
    const history = await Promise.all(results.slice(0, PAGE_SIZE).reverse().map((row) => openMessage(env, row)));
    return { inboxes, inbox, thread, recent: [], history, older: page(results) };
  }
  const { results } = await db.prepare(`SELECT t.id, t.peer, t.blocked, m.seq, m.created_at, m.status, m.body_sealed
    FROM sms_threads t JOIN sms_messages m ON m.seq = t.last_seq
    WHERE t.inbox_id = ? AND (t.last_at, t.last_seq) < (?, ?) ORDER BY t.last_at DESC, t.last_seq DESC LIMIT ?`)
    .bind(inbox.id, at, seq, PAGE_SIZE + 1).all<Thread & Stored>();
  const recent = await Promise.all(results.slice(0, PAGE_SIZE).map(async (row) => ({
    id: row.id, peer: row.peer, blocked: row.blocked, ...await openMessage(env, row),
  })));
  return { inboxes, inbox, recent, history: [], older: page(results) };
}

export function textable(input: string) {
  if (!/^\+?[\d ().-]{10,40}$/.test(input)) return null;
  const p = checkDialable(input);
  if (!p.ok || p.country !== 'US' || !parsePhoneNumberFromString(p.e164)?.isValid()) return null;
  return p.e164;
}

function delivery(status?: string): Status | null {
  switch (status) {
    case 'sent': case 'delivered': return status;
    case 'expired': case 'cancelled': case 'delivery_failed': case 'sending_failed': return 'failed';
    case 'delivery_unconfirmed': return 'unconfirmed';
    default: return null;
  }
}

export async function sendText(env: Env, accountId: string, inboxId: string, draft: TextDraft, consent: boolean, nonce: string) {
  const db = env.DB;
  const peer = textable(draft.to);
  if (!peer) throw new TextError('enter a US phone number with its area code.');
  if (!draft.text.trim() || draft.text.length > TEXT_LIMIT) throw new TextError(`enter a message of up to ${TEXT_LIMIT} characters.`);
  if (!consent) throw new TextError('confirm that the recipient agreed to receive this text.');
  if (!nonce.trim() || nonce.length > IDEMPOTENCY_KEY_MAX) throw new TextError('use a unique request key for this text.');
  const sender = await db.prepare(`SELECT i.id, i.profile_id, n.phone_number, i.sending ${ACTIVE} AND n.account_id = ? AND i.id = ?`)
    .bind(accountId, inboxId).first<Sender>();
  if (!sender) throw missing();
  if (!sender.sending) throw new TextError('this number can only receive texts.', 403);
  if (sender.phone_number === peer) throw new TextError('choose a different number to text.');

  // Commit the unique submission before the network request. Permission, ownership,
  // STOP and the rolling pilot limit are checked in the same write, including on double clicks.
  const request = 'sms_' + await sha256Hex(inboxId + ':' + nonce);
  const sealed = await sealKey(env.BETTER_AUTH_SECRET, draft.text);
  const at = now();
  const claimed = await db.prepare(`INSERT INTO sms_messages(inbox_id, peer, request_id, body_sealed, status, created_at, permission)
    SELECT i.id, ?1, ?2, ?3, 'submitting', ?4, ?5 ${ACTIVE}
    AND i.id = ?6 AND n.account_id = ?7 AND i.sending = 1 AND i.profile_id = ?8
    AND NOT EXISTS(SELECT 1 FROM sms_threads WHERE inbox_id = ?6 AND peer = ?1 AND blocked = 1)
    AND (SELECT COUNT(*) FROM sms_messages WHERE inbox_id = ?6 AND request_id IS NOT NULL AND created_at > ?9) < ?10
    AND (SELECT COUNT(*) FROM sms_messages WHERE inbox_id = ?6 AND request_id IS NOT NULL AND created_at > ?9 AND peer = ?1) < ?11
    ON CONFLICT(request_id) DO NOTHING`)
    .bind(peer, request, sealed, at, TEXT_PERMISSION, inboxId, accountId, sender.profile_id, at - 86_400_000, DAILY_LIMIT, RECIPIENT_LIMIT).run();
  if (!claimed.meta.changes) {
    const previous = await db.prepare('SELECT peer, body_sealed FROM sms_messages WHERE request_id = ? AND inbox_id = ?')
      .bind(request, inboxId).first<Pick<Stored, 'body_sealed'> & { peer: string }>();
    if (previous) {
      if (previous.peer !== peer || await unsealKey(env.BETTER_AUTH_SECRET, previous.body_sealed) !== draft.text) {
        throw new TextError('this request key already belongs to a different text. review the recipient and message.', 409);
      }
    } else {
      const blocked = await db.prepare('SELECT 1 FROM sms_threads WHERE inbox_id = ? AND peer = ? AND blocked = 1').bind(inboxId, peer).first();
      if (blocked) throw new TextError('this recipient has opted out of texts.', 403);
      const active = await db.prepare(`SELECT 1 ${ACTIVE} AND i.id = ? AND n.account_id = ? AND i.sending = 1`).bind(inboxId, accountId).first();
      if (!active) throw missing();
      throw new TextError(`text limit reached. in 24 hours you can send ${DAILY_LIMIT} texts from this number and ${RECIPIENT_LIMIT} to one recipient.`, 429);
    }
  } else {
    let carrierId: string | null = null;
    let status: Status;
    try {
      const result = await telnyx(env).sendText(sender.phone_number, peer, draft.text, sender.profile_id, request);
      carrierId = result.id;
      status = delivery(result.status) ?? 'queued';
    } catch (error) {
      // A timeout or an idempotency key still processing is not a rejection. Do not send again or log carrier
      // details that may contain the text. A signed receipt can still settle it.
      status = error instanceof TelnyxError && error.status >= 400 && error.status < 500 && ![408, 409].includes(error.status) ? 'failed' : 'unconfirmed';
      console.warn('text submission', status, error instanceof TelnyxError ? error.status : 'network or response error');
    }
    await db.prepare(`UPDATE sms_messages SET provider_id = ?, status = ? WHERE request_id = ? AND status = 'submitting'`)
      .bind(carrierId, status, request).run();
  }
  const row = await db.prepare(`${MESSAGE_SELECT} WHERE m.inbox_id = ? AND m.request_id = ?`).bind(inboxId, request).first<Arrival>();
  if (!row) throw missing();
  return { message: await messageView(env, sender, row), replayed: !claimed.meta.changes };
}

const address = z.object({ phone_number: z.string().min(1).max(32), status: z.string().nullish() });
const event = z.object({
  event_type: z.enum(['message.received', 'message.sent', 'message.finalized']),
  occurred_at: z.iso.datetime({ offset: true }),
  payload: z.object({
    id: z.string().min(1), messaging_profile_id: z.string().min(1), type: z.literal('SMS'),
    direction: z.enum(['inbound', 'outbound']), from: address, to: z.array(address).length(1),
    text: z.string().max(10_000).nullish(), received_at: z.iso.datetime({ offset: true }).nullish(),
    autoresponse_type: z.string().nullish(), tags: z.array(z.string()).nullish(),
  }),
});

// Telnyx enforces opt outs at the profile level too. Respect its keyword decision
// as well as standard exact keywords in messages that arrive without one.
function preference(body: string, auto?: string | null) {
  const keyword = (auto || body).trim().toUpperCase();
  if (/^(STOP|STOP ?ALL|UNSUBSCRIBE|CANCEL|END|QUIT|REVOKE|OPT[ -]?OUT)$/.test(keyword)) return 1;
  if (/^(START|UNSTOP)$/.test(keyword)) return 0;
  return null;
}

/** Called only after verifying the signature on the raw request. Ignore unrelated profiles and channels. */
export async function textEvent(env: Env, data: unknown) {
  const parsed = event.safeParse(data);
  if (!parsed.success) return;
  const { event_type: kind, occurred_at: occurred, payload: p } = parsed.data;
  // Store a US sender in the same form used for replies and STOP checks.
  // Short codes and international numbers stay as supplied by the carrier.
  const from = textable(p.from.phone_number) ?? p.from.phone_number;
  const to = textable(p.to[0].phone_number) ?? p.to[0].phone_number;
  if (kind === 'message.received') {
    if (p.direction !== 'inbound' || !p.text || !/^\+?[0-9]{3,15}$/.test(from)) return;
    // A delayed retry must not cross a provisioning boundary. Use the time the
    // carrier accepted the text, not the time we happened to receive this POST.
    const at = Date.parse(p.received_at ?? occurred);
    await env.DB.prepare(`INSERT INTO sms_messages(inbox_id, peer, provider_id, body_sealed, status, created_at, opt_out)
      SELECT i.id, ?, ?, ?, 'received', ?, ? ${ACTIVE} AND i.profile_id = ? AND n.phone_number = ? AND i.enabled_at <= ?
      ON CONFLICT(provider_id) DO NOTHING`)
      .bind(from, p.id, await sealKey(env.BETTER_AUTH_SECRET, p.text), at, preference(p.text, p.autoresponse_type),
        p.messaging_profile_id, to, at).run();
    return;
  }
  if (p.direction !== 'outbound') return;
  const status = delivery(p.to[0].status ?? undefined);
  if (!status) return;
  const tag = p.tags?.find((t) => /^sms_[a-f0-9]{64}$/.test(t)) ?? null;
  await env.DB.prepare(`UPDATE sms_messages SET provider_id = ?1, status = ?2
    WHERE (provider_id = ?1 OR (provider_id IS NULL AND request_id = ?3))
    AND request_id IS NOT NULL AND peer = ?4 AND inbox_id IN (SELECT i.id ${ACTIVE} AND i.profile_id = ?5 AND n.phone_number = ?6)
    AND (status IN ('submitting', 'queued') OR (status = 'sent' AND ?2 <> 'sent')
      OR (status = 'unconfirmed' AND ?2 IN ('delivered', 'failed')))`)
    .bind(p.id, status, tag, to, p.messaging_profile_id, from).run();
}

type Arrival = Stored & { id: string; thread_id: string; peer: string };
const MESSAGE_SELECT = `SELECT m.id, m.peer, t.id AS thread_id, m.seq, m.created_at, m.body_sealed, m.status
  FROM sms_messages m JOIN sms_threads t ON t.inbox_id = m.inbox_id AND t.peer = m.peer`;

async function messageView(env: Env, line: Inbox, row: Arrival): Promise<z.infer<typeof textOutput>> {
  const { body, status, created_at } = await openMessage(env, row);
  const inbound = status === 'received';
  return {
    id: row.id, thread_id: row.thread_id, inbox_id: line.id,
    from: inbound ? row.peer : line.phone_number, to: inbound ? line.phone_number : row.peer,
    direction: inbound ? 'inbound' : 'outbound', text: body, status, created_at: new Date(created_at).toISOString(),
  };
}

export async function listTextInboxes(db: D1Database, accountId: string) {
  const lines = await textInboxes(db, accountId);
  return { inboxes: lines.map((i) => ({ inbox_id: i.id, number: i.phone_number, can_send: !!i.sending })) };
}

/** Poll in insertion order. A delayed carrier event still appears after the last
 * cursor, even when its actual timestamp predates messages already seen. */
export async function listTexts(env: Env, accountId: string, input: z.infer<typeof listTextsInput>) {
  const { inbox_id, thread_id, message_id, before, after, limit } = input;
  if ([before, after, message_id].filter(Boolean).length > 1) throw new TextError('choose one of before, after or message_id.');
  const db = env.DB;
  const inbox = (await textInboxes(db, accountId)).find((i) => i.id === inbox_id);
  if (!inbox) throw missing();
  const conditions = ['m.inbox_id = ?'];
  const args: (string | number)[] = [inbox_id];
  if (thread_id) {
    conditions.push('m.peer = (SELECT peer FROM sms_threads WHERE id = ? AND inbox_id = ?)');
    args.push(thread_id, inbox_id);
  }
  if (message_id) {
    conditions.push('m.id = ?');
    args.push(message_id);
  }
  const cursor = before ?? after;
  if (cursor) {
    const anchor = await db.prepare('SELECT seq FROM sms_messages WHERE inbox_id = ? AND id = ?').bind(inbox_id, cursor).first<{ seq: number }>();
    if (!anchor) throw missing();
    conditions.push(after ? 'm.seq > ?' : 'm.seq < ?');
    args.push(anchor.seq);
  }
  const { results } = await db.prepare(`${MESSAGE_SELECT} WHERE ${conditions.join(' AND ')}
    ORDER BY m.seq ${after ? 'ASC' : 'DESC'} LIMIT ?`).bind(...args, limit + 1).all<Arrival>();
  if (message_id && !results.length) throw missing();
  const messages = await Promise.all(results.slice(0, limit).map((row) => messageView(env, inbox, row)));
  return { messages, has_more: results.length > limit };
}
