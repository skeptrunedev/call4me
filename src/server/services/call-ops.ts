import { LISTED_PRICE_CENTS, zdrPrice } from '../lib/rates';
import { checkDialable, formatPhone } from '../lib/phone';
import { sessionFor } from '../voice/stub';
import type { HangUpFrom } from '../voice/session';
import { accounts, dollars, type Account } from './accounts';
import { ACTIVE, BLOCKED_REDIAL_MS, CallError, calls, type CallRow, type CallWaitState, type Outcome, type Question, type TranscriptLine } from './calls';
import { callStore, callListColumns, creditMinutesLeft } from './call-store';
import { normalizeKey, sealKey, sha256Hex } from '../lib/keys';
import { callPrice, pricePerMinute } from './dialer';
import { PROFILE_FIELDS, type Catalog } from './intake';
import { joinRefusal, numbers } from './numbers';
import { profiles } from './profiles';
import { isScheduledId, scheduledCalls, scheduledView, type ScheduledRow, type ScheduledView } from './scheduled';
import { reloadOf } from './topups';
import { autoTopupOfAccount } from './auto-topups';

/**
 * The call operations behind both the MCP tools (mcp/server.ts) and the /api routes
 * (routes/calls.ts): each returns the structured result, and the caller words it for its surface.
 */

const callingNumber = (row: CallRow) => row.ring_number ?? row.from_number;

const callFinished = (row: Pick<CallRow, 'status' | 'answered_at' | 'ended_at' | 'error'> | CallWaitState, hasOutcome: boolean, at = Date.now()): boolean => {
  const ended = !ACTIVE.includes(row.status);
  const recapPending = ended && Boolean(row.answered_at) && !hasOutcome && !row.error && at - (row.ended_at ?? 0) < 60_000;
  return ended && !recapPending;
};

/**
 * What the far end's SIP response to an unanswered call means for the next step: only a busy line
 * is worth redialing soon. A line that declines one of our numbers keeps declining it (four or five
 * 603s in a row from the same lines).
 */
const UNANSWERED: Record<string, string> = {
  '486': 'the line was busy (SIP 486); trying again later may get through',
  '600': 'the line was busy (SIP 600); trying again later may get through',
  '603': 'the line declined the call without answering (SIP 603): a person or their call blocking turned it down, so redialing from the same call4me number will most likely be declined again',
  '607': 'the line rejected the call as unwanted (SIP 607); redialing from the same call4me number will be rejected again',
  '608': "the carrier rejected the call (SIP 608), usually its spam filtering; redialing from the same call4me number will be rejected again",
  '404': 'the number does not exist (SIP 404); check the number before calling again',
  '604': 'the number does not exist (SIP 604); check the number before calling again',
};

/**
 * A 603 the carrier's robocall screening sent before the phone rang (hangup_cause network_blocked)
 * is no decline: read as one ("a person or their call blocking turned it down"), it had agents
 * redialing personal phones within minutes, and each redial scores against the calling number.
 */
const NETWORK_BLOCKED = `the phone network blocked the call before it rang (its robocall screening, SIP 603): the person never saw it and didn't decline it. Redialing soon makes the block worse, so call4me won't redial this number from the same caller ID for ${BLOCKED_REDIAL_MS / 60_000} min; reach them another way meanwhile`;

/**
 * Who ended a finished call and why, in words: a drop on the phone network reads differently from
 * the business hanging up or call4me hanging up its side. Telnyx's hangup_source says which leg
 * ended it ('caller' is us on an outbound call); end_reason says why when it was us.
 */
export function howItEnded(row: CallRow, transcript: TranscriptLine[], hasThem = transcript.some((l) => l.role === 'them')): string | null {
  if (ACTIVE.includes(row.status)) return row.hangup_cause;
  if (!row.answered_at) return row.hangup_cause === 'network_blocked' ? NETWORK_BLOCKED : (UNANSWERED[row.sip_hangup_cause ?? ''] ?? row.hangup_cause);
  const them = row.direction === 'outbound' ? 'the business' : 'the caller';
  const ourLeg = row.direction === 'outbound' ? 'caller' : 'callee';
  let ended: string;
  if (row.error) ended = `call4me ended the call after a failure: ${row.error}`;
  else if (row.hangup_cause && row.hangup_cause !== 'normal_clearing') ended = `the call dropped on the phone network (${row.hangup_cause}), not a hang-up`;
  else if (row.hangup_source === ourLeg) ended = `call4me hung up: ${row.end_reason ?? 'no reason recorded'}`;
  else if (row.hangup_source && row.hangup_source !== 'unknown') ended = `${them} hung up`;
  else ended = row.end_reason ? `call4me hung up: ${row.end_reason}` : `${them} hung up, or the line dropped (the carrier did not say which side)`;
  // An answered line that never carried a word from them is worth knowing before redialing.
  if (!hasThem) ended += `. No speech ever came through from ${them}'s side of the line`;
  return ended;
}

/**
 * A live call this close to running out of credit warns the agent following it, so the user can add
 * credits before it ends (followCall). The low-credit email (services/low-credits.ts) covers calls
 * on hold only, and the 92 calls that ran out in the 30 days to Dec 17 mostly ended talking.
 */
const LOW_CREDIT_MINUTES = 5;

/**
 * About how many more minutes a live call can talk for. Projected with the account's other live
 * calls drawing on the same funds at their limits once its session has published its limit
 * (callStore.creditOutlook); counted on its own until then (creditMinutesLeft).
 */
async function talkMinutesLeft(env: Env, row: CallRow, now = Date.now()): Promise<number> {
  const outlook = await callStore(env.DB).creditOutlook(row, now);
  if (!outlook) return creditMinutesLeft(row, await accounts(env.DB).fundsCents(row.account_id), callPrice(env, row), now);
  const { runsOutAt } = outlook.talking;
  return runsOutAt === null ? Infinity : Math.floor((runsOutAt - now) / 60_000);
}

/**
 * The shape every call operation returns: what an agent needs to decide its next step. With
 * `creditMinutes` (talkMinutesLeft), a live call says how many minutes of credit it has left once
 * that is LOW_CREDIT_MINUTES or fewer.
 */
export function callView(row: CallRow, questions: Question[], callbacks: CallRow[] = [], creditMinutes: number | null = null) {
  const outcome = row.outcome ? (JSON.parse(row.outcome) as Outcome) : null;
  const transcript = row.transcript ? (JSON.parse(row.transcript) as TranscriptLine[]) : [];
  const listedHasThem = (row as CallRow & { transcript_has_them?: boolean | number }).transcript_has_them;
  const hasThem = listedHasThem === undefined ? transcript.some((l) => l.role === 'them') : Boolean(listedHasThem);
  // An answered call is finished once its recap is written (seconds after hangup), or if that failed.
  const finished = callFinished(row, Boolean(outcome));
  const creditLeft = creditMinutes !== null && row.status === 'in_progress' && row.answered_at ? creditMinutes : Infinity;
  return {
    id: row.id,
    status: row.status,
    finished,
    direction: row.direction,
    business: row.business,
    number: formatPhone(row.to_number),
    number_e164: row.to_number,
    // The call4me number the call is tied to, which rings the user to join. A call placed from the
    // user's own number (own_number, what the business saw) still rings them from a call4me number.
    calling_number: callingNumber(row) ? formatPhone(callingNumber(row)!) : null,
    calling_number_e164: callingNumber(row),
    own_number: row.ring_number && row.from_number ? formatPhone(row.from_number) : null,
    goal: row.goal,
    outcome,
    callback_for: row.callback_for,
    callbacks: callbacks.map((c) => ({ id: c.id, created_at: new Date(c.created_at).toISOString(), outcome: c.outcome ? (JSON.parse(c.outcome) as Outcome) : null })),
    open_questions: questions.filter((q) => !q.answer).map((q) => ({ id: q.id, question: q.question })),
    credit_minutes_left: creditLeft <= LOW_CREDIT_MINUTES ? Math.max(0, creditLeft) : null,
    answered_questions: questions.filter((q) => q.answer).map((q) => ({ id: q.id, question: q.question, answer: q.answer })),
    talk_minutes: row.billed_seconds ? Math.ceil(row.billed_seconds / 60) : 0,
    cost: dollars(row.cost_cents ?? 0),
    cost_cents: row.cost_cents ?? 0,
    hangup_cause: row.hangup_cause,
    ended: howItEnded(row, transcript, hasThem),
    error: row.error,
    created_at: new Date(row.created_at).toISOString(),
    transcript: transcript.map((l) => `${l.role}: ${l.text}`),
    /** Zero data retention (services/zdr.ts): its content is deleted an hour after it ends. */
    zero_data_retention: row.zdr === 1,
    content_deleted: row.purged_at !== null,
  };
}

export type CallView = ReturnType<typeof callView>;

/**
 * A call, or a scheduled call and the call it became. With waitSeconds it waits for something to
 * change (a new open question, the call finishing) before returning.
 */
export async function followCall(env: Env, accountId: string, id: string, waitSeconds: number): Promise<{ scheduled: ScheduledView | null; call: CallView | null }> {
  const db = calls(env.DB);
  let callId = id;
  let scheduled: ScheduledView | null = null;
  if (isScheduledId(callId)) {
    scheduled = scheduledView(await scheduledCalls(env.DB).forAccount(accountId, callId));
    if (!scheduled.call_id) return { scheduled, call: null };
    callId = scheduled.call_id;
  }
  let { row, questions: qs } = await db.forAccountWithQuestions(accountId, callId);
  if (waitSeconds > 0 && !callFinished(row, Boolean(row.outcome))) {
    const deadline = Date.now() + waitSeconds * 1000;
    const openAtStart = qs.filter((q) => !q.answer).length;
    // Poll only the status and open-question count while waiting: the full row (with transcript and
    // outcome JSON) is fetched once at the start and once after the wait ends. Back off after 10s
    // so a long wait does not issue a query every 1.5s for its whole life.
    const started = Date.now();
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, started + 10_000 > Date.now() ? 1500 : 3000));
      const state = await db.waitState(accountId, callId);
      if (callFinished(state, Boolean(state.has_outcome)) || Number(state.open_questions) > openAtStart) break;
    }
    ({ row, questions: qs } = await db.forAccountWithQuestions(accountId, callId));
  }
  const creditMinutes = row.status === 'in_progress' && row.answered_at ? await talkMinutesLeft(env, row) : null;
  return { scheduled, call: callView(row, qs, await db.callbacksFor(row.id), creditMinutes) };
}

/** followCall's result as one object: the call (with its schedule), or a schedule not dialed yet. */
export function followedView({ scheduled, call }: Awaited<ReturnType<typeof followCall>>) {
  if (!call) return { scheduled: scheduled!, finished: ['failed', 'canceled'].includes(scheduled!.status) };
  return scheduled ? { ...call, scheduled } : call;
}

/**
 * Recent calls, newest first, after the scheduled calls that have not dialed yet. With before (a
 * call id), the calls placed before that one instead, so an agent can page through an account's
 * whole history: next_before is the id to pass for the page after this one, null on the last.
 */
export async function listCalls(env: Env, accountId: string, limit: number, before?: string) {
  const store = calls(env.DB);
  const olderThan = before === undefined ? undefined : await store.beforeOf(accountId, before);
  const [rows, upcoming] = await Promise.all([store.list(accountId, limit + 1, olderThan), olderThan ? [] : scheduledCalls(env.DB).upcoming(accountId)]);
  const page = rows.slice(0, limit);
  return { calls: page.map((r) => callView(r, [])), scheduled: upcoming.map(scheduledView), next_before: rows.length > limit ? page[page.length - 1].id : null };
}

/**
 * The GET /api/calls fast path for an API key: resolve the account and read the page/schedules
 * in one parallel round trip instead of waiting for accounts.byKey first.
 */
export async function listCallsByApiKey(
  env: Env,
  rawKey: string,
  limit: number,
  before?: string,
): Promise<{ accountId: string; calls: CallView[]; scheduled: ReturnType<typeof scheduledView>[]; next_before: string | null } | null> {
  const presented = normalizeKey(rawKey);
  const keyHash = await sha256Hex(presented);
  const columns = callListColumns('c');
  const callsSql =
    before === undefined
      ? `SELECT a.id AS auth_account_id, a.key_sealed IS NULL AS auth_unsealed, ${columns}
         FROM accounts a LEFT JOIN calls c ON c.account_id = a.id
         WHERE a.key_hash = ?
         ORDER BY (c.id IS NULL), c.created_at DESC, c.id DESC LIMIT ?`
      : `SELECT a.id AS auth_account_id, a.key_sealed IS NULL AS auth_unsealed, b.id AS auth_before_found, ${columns}
         FROM accounts a
         LEFT JOIN calls b ON b.id = ? AND b.account_id = a.id
         LEFT JOIN calls c ON c.account_id = a.id AND b.id IS NOT NULL AND (c.created_at, c.id) < (b.created_at, b.id)
         WHERE a.key_hash = ?
         ORDER BY (c.id IS NULL), c.created_at DESC, c.id DESC LIMIT ?`;
  const args = before === undefined ? [keyHash, limit + 1] : [before, keyHash, limit + 1];
  const scheduledSql = `SELECT s.* FROM scheduled_calls s JOIN accounts a ON a.id = s.account_id WHERE a.key_hash = ? AND s.status = 'pending' ORDER BY s.call_at`;
  const [callResult, scheduledResult] = await Promise.all([
    env.DB.prepare(callsSql)
      .bind(...args)
      .all<CallRow & { auth_account_id: string; auth_unsealed: boolean | number; auth_before_found?: string | null; transcript_has_them: boolean | number }>(),
    env.DB.prepare(scheduledSql).bind(keyHash).all<ScheduledRow>(),
  ]);
  if (!callResult.results.length) return null;
  const first = callResult.results[0];
  if (before !== undefined && !first.auth_before_found) throw new CallError('no such call', 404);
  const accountId = first.auth_account_id;
  if (first.auth_unsealed) {
    await env.DB.prepare(`UPDATE accounts SET key_sealed = ? WHERE id = ? AND key_hash = ? AND key_sealed IS NULL`)
      .bind(await sealKey(env.BETTER_AUTH_SECRET, presented), accountId, keyHash)
      .run();
  }
  const rows = callResult.results.filter((r) => r.id !== null);
  const page = rows.slice(0, limit);
  return {
    accountId,
    calls: page.map((r) => callView(r, [])),
    scheduled: scheduledResult.results.map(scheduledView),
    next_before: rows.length > limit ? page[page.length - 1].id : null,
  };
}

export async function balanceView(env: Env, account: Account) {
  const [balance, reload, owned] = await Promise.all([
    accounts(env.DB).balanceCents(account.id),
    reloadOf(env.DB, account.id),
    numbers(env).views(account.id),
  ]);
  const auto = autoTopupOfAccount(account);
  const price = zdrPrice(pricePerMinute(env), account.zdr);
  return {
    balance: dollars(balance),
    balance_cents: balance,
    price_per_minute: dollars(price),
    // Destinations billed at their own price instead from the free US number (the UAE, Japan): a
    // mobile's, and a landline's where it's less.
    price_per_minute_by_country: Object.fromEntries(Object.entries(LISTED_PRICE_CENTS).map(([c, p]) => [c, dollars(zdrPrice(p.mobile, account.zdr))])),
    landline_price_per_minute_by_country: Object.fromEntries(Object.entries(LISTED_PRICE_CENTS).filter(([, p]) => p.landline < p.mobile).map(([c, p]) => [c, dollars(zdrPrice(p.landline, account.zdr))])),
    zero_data_retention: account.zdr === 1,
    answers_incoming_calls: account.answer_calls !== 0,
    // Unmetered: calls are never held back for credits, so there is no count of minutes left.
    ...(account.unmetered ? { unlimited: true } : {}),
    minutes_left: account.unmetered ? null : Math.floor(balance / price),
    phone_number: owned[0]?.number ?? null,
    numbers: owned,
    email: account.email,
    monthly_reload: reload ? { amount: dollars(reload.cents), status: reload.status, next: reload.renewsAt ? new Date(reload.renewsAt).toISOString().slice(0, 10) : null, subscriptions: reload.count } : null,
    auto_top_up: auto.cents !== null && auto.card && !auto.error ? { amount: dollars(auto.cents), below: dollars(auto.belowCents ?? 0), card: auto.card } : null,
    ...(auto.cents !== null && auto.error ? { auto_top_up_failed: auto.error } : {}),
  };
}

/**
 * What the account spent over the last `days` days: totals, then by day (in the user's time zone)
 * and by business, so an agent can answer "where did my balance go?" (Perry asked for this after
 * $14 went on 13 calls he didn't remember adding up).
 */
export type UsageView = Awaited<ReturnType<typeof usageView>>;

export async function usageView(env: Env, accountId: string, days: number, timezone = 'UTC') {
  let dayOf: Intl.DateTimeFormat;
  try {
    dayOf = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    throw new CallError(`timezone: "${timezone}" is not an IANA time zone like "America/New_York"`);
  }
  const since = Date.now() - days * 86_400_000;
  const [{ results: rows }, ledger, balance] = await Promise.all([
    env.DB.prepare(`SELECT business, created_at, cost_cents, billed_seconds, hold_seconds FROM calls WHERE account_id = ? AND created_at >= ? AND cost_cents > 0 ORDER BY created_at`)
      .bind(accountId, since)
      .all<{ business: string; created_at: number; cost_cents: number; billed_seconds: number | null; hold_seconds: number }>(),
    env.DB.prepare(
      `SELECT CAST(COALESCE(SUM(CASE WHEN kind = 'number' THEN -amount_cents ELSE 0 END), 0) AS BIGINT) AS numbers_cents,
              CAST(COALESCE(SUM(CASE WHEN kind IN ('topup', 'reload', 'adjustment', 'refund') AND amount_cents > 0 THEN amount_cents ELSE 0 END), 0) AS BIGINT) AS added_cents
       FROM ledger WHERE account_id = ? AND created_at >= ?`,
    ).bind(accountId, since).first<{ numbers_cents: number; added_cents: number }>(),
    accounts(env.DB).balanceCents(accountId),
  ]);
  const byDay = new Map<string, { calls: number; cents: number }>();
  const byBusiness = new Map<string, { calls: number; cents: number }>();
  let spent = 0, talkSeconds = 0, holdSeconds = 0;
  for (const r of rows) {
    spent += r.cost_cents;
    talkSeconds += r.billed_seconds ?? 0;
    holdSeconds += r.hold_seconds;
    for (const [map, key] of [[byDay, dayOf.format(r.created_at)], [byBusiness, r.business]] as const) {
      const entry = map.get(key) ?? { calls: 0, cents: 0 };
      entry.calls++;
      entry.cents += r.cost_cents;
      map.set(key, entry);
    }
  }
  return {
    days,
    timezone,
    calls: rows.length,
    calls_spent: dollars(spent),
    calls_spent_cents: spent,
    talk_minutes: Math.round(talkSeconds / 60),
    hold_minutes: Math.round(holdSeconds / 60),
    numbers_spent: dollars(ledger?.numbers_cents ?? 0),
    credits_added: dollars(ledger?.added_cents ?? 0),
    balance: dollars(balance),
    by_day: [...byDay].map(([date, d]) => ({ date, calls: d.calls, spent: dollars(d.cents), spent_cents: d.cents })),
    by_business: [...byBusiness].sort((a, b) => b[1].cents - a[1].cents).slice(0, 10).map(([business, d]) => ({ business, calls: d.calls, spent: dollars(d.cents), spent_cents: d.cents })),
  };
}

export const categoriesView = (intake: Catalog) => ({ categories: intake.categories.map((c) => ({ slug: c.slug, name: c.name, examples: c.examples })) });

/** What a kind of call needs before dialing, and which of that the saved profile already has. */
export async function requirementsView(env: Env, intake: Catalog, accountId: string, slug: string) {
  const category = intake.bySlug(slug);
  if (!category) throw new CallError(`unknown category; one of: ${intake.slugs.join(', ')}`, 404);
  const profile = await profiles(env.DB).get(accountId);
  const fields = category.fields.map((f) => ({
    key: f.key,
    label: f.label,
    required: f.required,
    ask: f.ask,
    from_profile: f.profile ?? null,
    known: Boolean(f.profile && profile[f.profile]),
  }));
  return { category: category.slug, name: category.name, fields };
}

export async function profileView(env: Env, intake: Catalog, accountId: string) {
  const saved = await profiles(env.DB).get(accountId);
  const profile = Object.fromEntries(intake.profileKeys.filter((k) => saved[k]).map((k) => [k, saved[k]]));
  const missing = intake.profileKeys.filter((k) => !profile[k] && !PROFILE_FIELDS[k].optional);
  return { profile, missing };
}

/** Merges into the saved profile; an empty string removes a field. */
export async function saveProfile(env: Env, intake: Catalog, accountId: string, fields: Record<string, string | undefined>) {
  const saved = await profiles(env.DB).update(accountId, Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Record<string, string>);
  return { profile: Object.fromEntries(intake.profileKeys.filter((k) => saved[k]).map((k) => [k, saved[k]])) };
}

/** Rings the user (or `phone`) and patches them into a live call, to take it over or listen in. */
export async function connectPerson(env: Env, accountId: string, callId: string, opts: { phone?: string; mode: 'join' | 'listen' }) {
  const row = await calls(env.DB).forAccount(accountId, callId);
  if (!ACTIVE.includes(row.status) || !row.answered_at) throw new CallError('the call is not live', 409);
  let phone: string | undefined;
  if (opts.phone) {
    const p = checkDialable(opts.phone);
    if (!p.ok) throw new CallError(`phone: ${p.reason}`);
    const refusal = await joinRefusal(env.DB, accountId, p);
    if (refusal) throw new CallError(`phone: ${refusal}`);
    phone = p.e164;
  }
  const res = await sessionFor(env, row.id).fetch('https://session/connect-person', { method: 'POST', body: JSON.stringify({ phone, mode: opts.mode }) });
  const { message } = (await res.json()) as { message: string };
  return { call_id: row.id, message };
}

/** Ends a live call for the user; `from` says where, for the call's end reason. */
export async function hangUp(env: Env, accountId: string, callId: string, from: HangUpFrom = 'agent') {
  const row = await calls(env.DB).forAccount(accountId, callId);
  if (!ACTIVE.includes(row.status)) throw new CallError('the call is not live', 409);
  const res = await sessionFor(env, row.id).fetch('https://session/hang-up', { method: 'POST', body: JSON.stringify({ from }) });
  const { message } = (await res.json()) as { message: string };
  return { call_id: row.id, message };
}

/**
 * Records the answer to a question and hands it to the caller, who relays it on the line. A new
 * answer to a question already answered goes to the caller as a correction; the same answer again
 * (an agent retrying) is not passed on twice.
 */
export async function answerQuestion(env: Env, accountId: string, callId: string, questionId: string, answer: string) {
  const { previous, ...q } = await calls(env.DB).answer(accountId, callId, questionId, answer.trim());
  const corrected = previous !== null && previous !== q.answer;
  if (previous !== q.answer) await sessionFor(env, callId).fetch('https://session/answer', { method: 'POST', body: JSON.stringify({ id: q.id, question: q.question, answer: q.answer, corrected }) });
  return { id: q.id, question: q.question, answer: q.answer!, corrected };
}

/**
 * Something new for the caller while the call is up, at any time, not only in answer to its
 * question: more information, a change of plan, one more thing to ask. The caller follows it for
 * the rest of the call (voice/session.ts steer). Refused once the call has ended, or before its
 * session is set up, since nothing would hear it.
 */
export async function steerCall(env: Env, accountId: string, callId: string, message: string) {
  const row = await calls(env.DB).forAccount(accountId, callId);
  if (!ACTIVE.includes(row.status)) throw new CallError('the call is not live', 409);
  const res = await sessionFor(env, row.id).fetch('https://session/steer', { method: 'POST', body: JSON.stringify({ message: message.trim() }) });
  const { message: said } = (await res.json()) as { message: string };
  if (!res.ok) throw new CallError(said, 409);
  return { call_id: row.id, message: said };
}
