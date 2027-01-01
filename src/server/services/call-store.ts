/**
 * The calls table and its ledger: the rows, their billing and the per-call questions. The voice
 * Worker uses only this, so placing calls (intake, numbers, the drip) stays out of its bundle and a
 * change there does not redeploy it, which locks out new calls for a few minutes each time.
 */
import { newId, now } from '../lib/ids';
import type { OpenTask } from '../voice/prompt';
import { accounts } from './accounts';

export type CallStatus = 'queued' | 'dialing' | 'in_progress' | 'completed' | 'no_answer' | 'busy' | 'failed' | 'canceled';
export const ACTIVE: CallStatus[] = ['queued', 'dialing', 'in_progress'];
/**
 * An audio drop this close to the end is the hangup itself (the stream can close a moment before
 * Telnyx reports it), not a call that went silent: it bills as usual.
 */
const AUDIO_LOSS_GRACE_MS = 5_000;
/**
 * The session's reason when Telnyx stops the phone's media stream. Telnyx stops it whenever the call
 * ends, a moment before its hangup webhook says who hung up, and still takes our hangup then: so it
 * is call4me's reason only when the other side didn't hang up first. Of the 1,056 answered calls that
 * read it in the 14 days to Dec 27, 1,055 were the business we called, or whoever called us, hanging
 * up (Lowe's on Dec 26 among them, and a call to Ukraine just after a fix that relied on the hangup
 * being refused).
 */
export const STREAM_STOPPED = 'the phone audio stream stopped';
/** The session's reason when it hangs up because the credits that paid for the call are used up. */
export const OUT_OF_CREDITS = 'the account ran out of credits';
/** SQL: Telnyx's hangup_source naming the other side of this call: the callee we called, or the caller who called us. */
const OTHER_SIDE = `CASE direction WHEN 'outbound' THEN 'callee' ELSE 'caller' END`;

export interface Brief {
  category?: string;
  on_behalf_of: string;
  facts: string;
  flexibility: string;
  timezone: string | null;
  max_minutes: number;
  /** Hang up when no person has come on this many seconds after pickup (place_call wait_for_person_seconds). */
  wait_for_person_seconds?: number;
  /** When to patch the user in without being asked. */
  connect_when?: string | null;
  /** Ring the user to listen in as soon as the business answers. */
  listen_in?: boolean;
  /** Who joins instead of the owner when the call named someone (connect_number, connect_name); a callback about it rings them too. */
  connect_number?: string;
  connect_name?: string;
  /** The first name the caller goes by ("Jordan"); none by default. */
  caller_name?: string | null;
  /** The accent or dialect the caller holds ("Austrian German"); its voice's own by default. */
  accent?: string | null;
  /** The company the caller calls as ("Acme"); callbacks to the number it called from answer the same way. */
  calling_as?: string | null;
  /** The number the business is given to call back, when the user named one; else the number the call came from. */
  callback_number?: string | null;
  /** The caller opens by saying it's an AI and the call is recorded (announce_ai). */
  announce_ai?: boolean;
  /**
   * What the user sent the caller during the call (call4me_steer_call), oldest first, masked as its
   * transcript is (callStore.addUpdate). A callback about the task follows them over the rest (openTaskOf).
   */
  updates?: string[];
}

export interface TranscriptLine {
  /** 'note' marks what happened on the line rather than what was said (the person joining or leaving). */
  role: 'caller' | 'them' | 'note';
  text: string;
  at: number;
}

export interface Outcome {
  result: 'done' | 'partial' | 'not_possible' | 'voicemail' | 'call_back_later';
  summary: string;
  details?: Record<string, unknown>;
}

export interface CallRow {
  id: string;
  account_id: string;
  direction: 'outbound' | 'inbound';
  to_number: string;
  from_number: string | null;
  /** Set when from_number is the user's own verified number: the call4me number that rings them to join. */
  ring_number: string | null;
  business: string;
  goal: string;
  brief: string;
  status: CallStatus;
  telnyx_call_control_id: string | null;
  answered_at: number | null;
  ended_at: number | null;
  billed_seconds: number | null;
  cost_cents: number | null;
  /** Seconds on hold already over (billed at half price), and when a hold still going started. */
  hold_seconds: number;
  hold_since: number | null;
  /** Seconds the account holder spent on the call (patched in), and when they joined if still on now. */
  person_seconds: number;
  person_since: number | null;
  /** When the call's audio first reached the voice session; null if Telnyx never connected it. */
  audio_at: number | null;
  /** When its audio stream dropped, while it has not come back; null once audio flows again. */
  audio_lost_at: number | null;
  hold_cents: number | null;
  outcome: string | null;
  transcript: string | null;
  hangup_cause: string | null;
  /** The far end's SIP response at hangup: on an unanswered call, '486' busy, '603' declined, '604' no such number... */
  sip_hangup_cause: string | null;
  /** Telnyx's hangup_source: 'caller' (our side, on an outbound call), 'callee', or 'unknown'. */
  hangup_source: string | null;
  /** Set when call4me itself hung up: why (the task was done, the user asked, the time limit...). */
  end_reason: string | null;
  error: string | null;
  /** Inbound only: the outbound call whose unfinished task this callback picked up. */
  callback_for: string | null;
  /** Inbound only: the unfinished tasks the line was told it may finish, a JSON list of call ids, in the order it heard them. */
  callback_tasks: string | null;
  /** The Idempotency-Key the request placing it sent, and its body's fingerprint (lib/idempotency.ts). */
  idempotency_key: string | null;
  idempotency_hash: string | null;
  /** Where the call was placed from: web, api, mcp, mcp_chatgpt, mcp_claude, x402, instinct, link, scheduled. */
  channel: string | null;
  /** ISO country of to_number when the call was placed (for destination economics). */
  destination_country: string | null;
  /** 1 for a call made or answered with zero data retention on (services/zdr.ts): billed at 1.5x, its content deleted after it ends. */
  zdr: number;
  /** When the call's content was deleted (zero data retention, or on request); null before that. */
  purged_at: number | null;
  /** When support marked the call for deletion on request (scripts/delete-calls.mjs); purged like a zero data retention call. */
  delete_requested_at: number | null;
  /** Failed purge runs so far, and the earliest time the next one may start (services/zdr.ts). */
  purge_attempts: number;
  purge_next_at: number | null;
  /**
   * When the voice session found this call's hold running out of credits (callStore.lowCredits), when
   * it then wraps up unless credits are added, and the minutes that left. Null on every other call.
   */
  low_credit_at: number | null;
  low_credit_deadline_at: number | null;
  low_credit_minutes: number | null;
  /** The low-credit email (services/low-credits.ts): sent, refused by the recipient's server, or claimed by a cron run until then. */
  low_credit_email_sent_at: number | null;
  low_credit_email_rejected_at: number | null;
  low_credit_email_claim_until: number | null;
  /**
   * The call's next time limit and its price a minute, as its voice session keeps them (session.ts
   * scheduleAlarm), for the credit projection of the account's other live calls (projectCredits).
   * Null until the call is answered.
   */
  limit_at: number | null;
  price_cents: number | null;
  created_at: number;
}

/** Results that leave a task open: a callback to the account's number can still finish it. */
export const OPEN_RESULTS: Outcome['result'][] = ['voicemail', 'call_back_later', 'partial'];
/** How long an unfinished task waits for a callback. */
export const CALLBACK_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * An unfinished task an incoming call is offered (openTasksStatement). Its brief and last outcome
 * come only with the tasks the line is told in full; the rest go by name until one is brought up.
 */
export type OfferedTask = Pick<CallRow, 'id' | 'to_number' | 'business' | 'goal' | 'created_at' | 'zdr'> & { brief: string | null; outcome: string | null };

/** A task the line is told in full: what it may share and agree to, and how it went last time. */
export type TaskInFull = OfferedTask & { brief: string };

/**
 * How much of a task's updates a callback is told, the newest first: as much as its facts may run to
 * (lib/call-schema.ts). Three tasks told in full, each with the most updates a call takes
 * (session.ts MAX_STEERS), would otherwise pass GPT-Live's limit on startup instructions.
 */
const TASK_UPDATE_CHARS = 3_000;

/** The newest updates that fit in TASK_UPDATE_CHARS together, oldest first as they were sent. */
function latestUpdates(updates: string[]): string[] {
  let left = TASK_UPDATE_CHARS;
  let from = updates.length;
  while (from > 0 && updates[from - 1].length <= left) left -= updates[--from].length;
  return updates.slice(from);
}

/** A task as the line is told it (voice/prompt.ts taskBlock); `caller` is the number calling in. */
export function openTaskOf(t: TaskInFull, caller: string): OpenTask {
  const b = JSON.parse(t.brief) as Brief;
  return {
    business: t.business,
    goal: t.goal,
    onBehalfOf: b.on_behalf_of,
    facts: b.facts,
    flexibility: b.flexibility,
    updates: latestUpdates(b.updates ?? []),
    when: new Date(t.created_at).toISOString().slice(0, 10),
    lastResult: t.outcome ? (JSON.parse(t.outcome) as Outcome).summary : null,
    theirs: t.to_number === caller,
  };
}

/**
 * The task a callback is about when it's clear up front: the one placed to the number calling in.
 * A lone open task says nothing about who is calling: a customer's wife trying his line was answered
 * and filed as the store he'd called two weeks before (call_i6sxvcl2liqbsw7w). From any other number
 * the tasks are only offered, and the recap files the call under the one it turned out to be about.
 */
export function likelyTask<T extends Pick<CallRow, 'to_number'>>(tasks: T[], from: string): T | null {
  return tasks.find((t) => t.to_number === from) ?? null;
}

export interface Question {
  id: string;
  question: string;
  answer: string | null;
  asked_at: number;
  answered_at: number | null;
}

/** The few call columns followCall's wait loop needs, without loading the transcript or outcome. */
export interface CallWaitState {
  status: CallStatus;
  answered_at: number | null;
  ended_at: number | null;
  error: string | null;
  has_outcome: boolean | number;
  open_questions: number;
}

export class CallError extends Error {
  constructor(
    message: string,
    public status = 400,
    /** The call row this refusal left behind (failed), when it got that far. */
    public callId: string | null = null,
    /** Refused for now only (a voice deploy): placing it again after this many seconds goes through. */
    public retryInSeconds: number | null = null,
  ) {
    super(message);
  }
}

/**
 * Calls default to 30 minutes; an explicit cap can reach Telnyx's 4 hour ceiling. A call still on
 * hold when its cap comes up holds `holdExtensionMinutes` more credits and keeps waiting, and one
 * still mid-conversation holds `talkExtensionMinutes` more to finish it, as long as the balance
 * covers it, up to that ceiling.
 */
export const LIMITS = {
  defaultMinutes: 30,
  maxMinutes: 240,
  holdExtensionMinutes: 15,
  talkExtensionMinutes: 2,
};

const DIGIT_SAID = ['(?:0|zero|oh)', '(?:1|one)', '(?:2|two)', '(?:3|three)', '(?:4|four)', '(?:5|five)', '(?:6|six)', '(?:7|seven)', '(?:8|eight)', '(?:9|nine)'];

/**
 * A secret made of digits, written any way the caller's transcript or prompt writes it: "4242",
 * "4 2 4 2", "4-2-4-2" or "four two four two". The caller reads digits out as words, and its
 * prompt spaces long numbers out (prompt.ts readableNumbers), so the literal value alone misses it.
 */
function spokenSecret(secret: string): RegExp | null {
  const digits = secret.replace(/[\s-]/g, '');
  if (!/^\d{3,}$/.test(digits)) return null;
  return new RegExp(`\\b${[...digits].map((d) => DIGIT_SAID[Number(d)]).join('[\\s,.-]*')}\\b`, 'gi');
}

/** Mask each secret in a line of transcript: its literal value, and a number's digits spaced out or said as words. */
export function redact(text: string, secrets: string[]): string {
  return secrets.reduce((t, s) => {
    if (s.length < 3) return t;
    const masked = t.split(s).join('••••');
    const spoken = spokenSecret(s);
    return spoken ? masked.replace(spoken, '••••') : masked;
  }, text);
}

/**
 * What a call costs: every started minute at the call's price, except whole minutes spent on hold,
 * which are half price. `holdSeconds` beyond the call's length are ignored.
 */
export function billedCents(talkSeconds: number, pricePerMinuteCents: number, holdSeconds = 0): number {
  const minutes = Math.ceil(talkSeconds / 60);
  const holdMinutes = Math.min(minutes, Math.floor(Math.min(holdSeconds, talkSeconds) / 60));
  return (minutes - holdMinutes) * pricePerMinuteCents + Math.ceil((holdMinutes * pricePerMinuteCents) / 2);
}

/** Seconds on hold by `at`: the holds already over plus one still going. */
const holdSecondsAt = (row: Pick<CallRow, 'hold_seconds' | 'hold_since'>, at: number) =>
  (row.hold_seconds ?? 0) + (row.hold_since ? Math.max(0, Math.round((at - row.hold_since) / 1000)) : 0);

type Metered = Pick<CallRow, 'answered_at' | 'hold_seconds' | 'hold_since'>;

/**
 * What a call has cost by `at`: its answered time, with hold minutes at half price. Time the user
 * spends on the call themselves counts like the rest: free joined time would make any call free by
 * joining at pickup.
 */
function costAt(row: Metered, at: number, pricePerMinuteCents: number): { cents: number; seconds: number; holdSeconds: number } {
  const seconds = row.answered_at ? Math.max(0, Math.round((at - row.answered_at) / 1000)) : 0;
  const holdSeconds = Math.min(holdSecondsAt(row, at), seconds);
  return { cents: seconds > 0 ? billedCents(seconds, pricePerMinuteCents, holdSeconds) : 0, seconds, holdSeconds };
}

/**
 * Credits held for a call that its time up to `at` hasn't used. They are held at full price, so a
 * call that spent its time on hold has about half its credits left when its limit comes up.
 */
export function unusedHoldCents(row: Pick<CallRow, 'hold_cents'> & Metered, at: number, pricePerMinuteCents: number): number {
  if (!row.hold_cents || !row.answered_at) return 0;
  return Math.max(0, row.hold_cents - costAt(row, at, pricePerMinuteCents).cents);
}

/** The latest a call answered at `answeredAt` may run: a little before Telnyx's own time limit. */
export const ceilingAt = (answeredAt: number) => answeredAt + (LIMITS.maxMinutes * 60 - 45) * 1000;

/**
 * What extending a call by up to `want` minutes at `at` takes: the minutes `balance` and the call's
 * unused held credits pay for, and the cents of that held from the balance. Zero minutes when they
 * can't cover one.
 */
function extension(row: Pick<CallRow, 'hold_cents'> & Metered, want: number, pricePerMinuteCents: number, balance: number, at: number): { minutes: number; cents: number } {
  const unused = unusedHoldCents(row, at, pricePerMinuteCents);
  const minutes = Math.min(want, Math.floor((balance + unused) / pricePerMinuteCents));
  return minutes < 1 ? { minutes: 0, cents: 0 } : { minutes, cents: Math.max(0, minutes * pricePerMinuteCents - unused) };
}

/**
 * About how many more minutes a call answered and still running at `at` can talk for: its unused
 * held credits and the account's funds, at full price. Its extensions at the time limit hold from
 * the same funds (extend), so this is when it ends, even mid-conversation, unless credits are
 * added. Hold minutes bill at half, so a call on hold lasts longer. Infinite when unmetered. Counts
 * the call on its own: once its limit is known, projectCredits counts the account's other live calls too.
 */
export function creditMinutesLeft(row: Pick<CallRow, 'hold_cents'> & Metered, fundsCents: number, pricePerMinuteCents: number, at: number): number {
  return Math.floor((unusedHoldCents(row, at, pricePerMinuteCents) + fundsCents) / pricePerMinuteCents);
}

/**
 * A live call as the credit projection sees it: what it has held and used, its next time limit
 * `limitAt`, its price, and whether it holds from now on (extended LIMITS.holdExtensionMinutes at a
 * time, its minutes at half price) or talks (LIMITS.talkExtensionMinutes at a time, at full price).
 */
export type Projected = Pick<CallRow, 'hold_cents'> & Metered & { limitAt: number; pricePerMinuteCents: number; holding: boolean };

/** When a projected call's credits run out, and whether its next limit gets the full extension it asks for. */
export type Projection = { runsOutAt: number | null; nextInFull: boolean };

/** A live call's credits on hold from now on, and talking from now on (callStore.creditOutlook). */
export type CreditOutlook = { holding: Projection; talking: Projection };

/**
 * When `call` wraps up for lack of credits, if none are added and the account's live calls go on as
 * they are: each limit, the call's and `others'` in turn, holds what `funds` and that call's unused
 * credits pay for of its next extension (as extend does), and the call wraps up at the first of its
 * own that gets nothing. Another call that gets nothing ends there, and its unused credits go back to
 * the funds. A short extension is not the last: hold minutes are held at full price and billed at
 * half, so one leaves credits for a shorter one after it. `runsOutAt` is null when the call reaches
 * its ceiling first, which ends it whatever the balance. On a tie the other calls go first.
 *
 * ps06756's three calls (Dec 18) each counted the whole $2.24 as its own; vera's call, talking
 * between short holds, was projected to hold to the end and hung up 7 minutes before its warning said.
 */
export function projectCredits(call: Projected, others: Projected[], funds: number, now: number): Projection {
  if (!call.answered_at) return { runsOutAt: null, nextInFull: true };
  // The hold under way, or none: from `now` on, a call holding holds and one talking talks.
  const going = [...others.filter((c) => c.answered_at), call].map((c) => ({
    ...c,
    ...(c.holding ? { hold_since: c.hold_since ?? now } : { hold_seconds: holdSecondsAt(c, now), hold_since: null }),
    at: c.limitAt,
  }));
  const target = going[going.length - 1];
  let nextInFull: boolean | null = null;
  for (;;) {
    const c = going.reduce((a, b) => (b.at < a.at ? b : a));
    const want = Math.min(c.holding ? LIMITS.holdExtensionMinutes : LIMITS.talkExtensionMinutes, Math.floor((ceilingAt(c.answered_at!) - c.at) / 60_000));
    const { minutes, cents } = want < 1 ? { minutes: 0, cents: 0 } : extension(c, want, c.pricePerMinuteCents, funds, c.at);
    if (c === target) {
      nextInFull ??= minutes === want;
      if (want < 1) return { runsOutAt: null, nextInFull };
      if (!minutes) return { runsOutAt: c.at, nextInFull };
    } else if (!minutes) {
      funds += unusedHoldCents(c, c.at, c.pricePerMinuteCents);
      going.splice(going.indexOf(c), 1);
      continue;
    }
    funds -= cents;
    c.hold_cents = (c.hold_cents ?? 0) + cents;
    c.at += minutes * 60_000;
  }
}

/** A hold's low-credit deadline from its projection: none while its next limit gets a full extension, so nothing to warn about yet. */
export const lowCreditDeadline = ({ runsOutAt, nextInFull }: Projection): number | null => (nextInFull ? null : runsOutAt);

/** A row as projectCredits sees it, once its session has published its limit and price. */
const projectedRow = (row: Pick<CallRow, 'hold_cents' | 'limit_at' | 'price_cents'> & Metered): Projected | null =>
  row.limit_at === null || row.price_cents === null ? null : { ...row, limitAt: row.limit_at, pricePerMinuteCents: row.price_cents, holding: row.hold_since !== null };

/** Columns for a call list: everything callView needs, without the transcript body. */
export function callListColumns(alias = ''): string {
  const p = alias ? `${alias}.` : '';
  return `${p}id, ${p}account_id, ${p}direction, ${p}to_number, ${p}from_number, ${p}ring_number, ${p}business, ${p}goal, ${p}status,
    ${p}answered_at, ${p}ended_at, ${p}billed_seconds, ${p}cost_cents, ${p}outcome, ${p}hangup_cause, ${p}sip_hangup_cause,
    ${p}hangup_source, ${p}end_reason, ${p}error, ${p}callback_for, ${p}zdr, ${p}purged_at, ${p}created_at,
    (instr(COALESCE(${p}transcript, ''), '"role":"them"') > 0) AS transcript_has_them`;
}

export function callStore(db: D1Database) {
  return {
    byId(id: string): Promise<CallRow | null> {
      return db.prepare(`SELECT * FROM calls WHERE id = ?`).bind(id).first<CallRow>();
    },

    byIdempotencyKey(accountId: string, key: string): Promise<CallRow | null> {
      return db.prepare(`SELECT * FROM calls WHERE account_id = ? AND idempotency_key = ?`).bind(accountId, key).first<CallRow>();
    },

    /** The carrier never took the call: free its Idempotency-Key, so a retry with it places the call. */
    async releaseIdempotencyKey(id: string): Promise<void> {
      await db.prepare(`UPDATE calls SET idempotency_key = NULL, idempotency_hash = NULL WHERE id = ?`).bind(id).run();
    },

    async forAccount(accountId: string, id: string): Promise<CallRow> {
      const row = await db.prepare(`SELECT * FROM calls WHERE id = ? AND account_id = ?`).bind(id, accountId).first<CallRow>();
      if (!row) throw new CallError('no such call', 404);
      return row;
    },

    /** The cursor for paginating before a call, without loading the call's row. */
    async beforeOf(accountId: string, id: string): Promise<Pick<CallRow, 'id' | 'created_at'>> {
      const row = await db.prepare(`SELECT id, created_at FROM calls WHERE id = ? AND account_id = ?`).bind(id, accountId).first<Pick<CallRow, 'id' | 'created_at'>>();
      if (!row) throw new CallError('no such call', 404);
      return row;
    },

    /** forAccount and questions in one round trip: both callers read them together. */
    async forAccountWithQuestions(accountId: string, id: string): Promise<{ row: CallRow; questions: Question[] }> {
      const { results } = await db
        .prepare(
          `SELECT c.*, q.id AS q_id, q.question AS q_question, q.answer AS q_answer, q.asked_at AS q_asked_at, q.answered_at AS q_answered_at
           FROM calls c LEFT JOIN call_questions q ON q.call_id = c.id
           WHERE c.id = ? AND c.account_id = ? ORDER BY q.asked_at`,
        )
        .bind(id, accountId)
        .all<CallRow & { q_id: string | null; q_question: string | null; q_answer: string | null; q_asked_at: number | null; q_answered_at: number | null }>();
      if (!results.length) throw new CallError('no such call', 404);
      const questions = results
        .filter((r) => r.q_id !== null)
        .map((r) => ({ id: r.q_id!, question: r.q_question!, answer: r.q_answer, asked_at: r.q_asked_at!, answered_at: r.q_answered_at }));
      const row = { ...results[0] } as CallRow & Record<string, unknown>;
      for (const key of ['q_id', 'q_question', 'q_answer', 'q_asked_at', 'q_answered_at']) delete row[key];
      return { row: row as CallRow, questions };
    },

    /** Lightweight poll for followCall while a call is still active. */
    async waitState(accountId: string, id: string): Promise<CallWaitState> {
      const row = await db
        .prepare(
          `SELECT c.status, c.answered_at, c.ended_at, c.error, (c.outcome IS NOT NULL AND c.outcome <> '') AS has_outcome,
             (SELECT COUNT(*) FROM call_questions q WHERE q.call_id = c.id AND q.answer IS NULL) AS open_questions
           FROM calls c WHERE c.id = ? AND c.account_id = ?`,
        )
        .bind(id, accountId)
        .first<CallWaitState>();
      if (!row) throw new CallError('no such call', 404);
      return row;
    },

    byControlId(controlId: string): Promise<CallRow | null> {
      return db.prepare(`SELECT * FROM calls WHERE telnyx_call_control_id = ?`).bind(controlId).first<CallRow>();
    },

    /** openTasksStatement's tasks, all of them told by name (none in full). */
    async openTasks(accountId: string, line: string, caller = '', inFull = 0, at = now()): Promise<OfferedTask[]> {
      const { results } = await this.openTasksStatement(accountId, line, caller, inFull, at).all<OfferedTask>();
      return results;
    },

    /**
     * Every task an incoming call to `line` from `caller` may be about: outbound calls placed from
     * that line whose task is still open (OPEN_RESULTS) and that nothing later finished, one per
     * business number (three voicemails to one office are one task, its newest), in the order the
     * line hears them: the one placed to the caller's own number first, then newest first. The first
     * `inFull` carry their brief and last outcome (TaskInFull); the rest are told by name only.
     *
     * There is no cap: a business calling back about a quote it was asked for three days before was
     * 42nd of its line's 114 open tasks, and taken for a stranger while the line knew only the 3
     * newest, out of the account's 20 newest across all its lines (call_nmkemvpviz1uoza8, Dec 14,
     * 2026). What finished a task is found through indexes (calls_callback_for, calls_number) rather
     * than every later call of the account, so a busy account's line still answers in time: a task's
     * callbacks are its own account's and come after it, so callback_for alone finds them.
     */
    openTasksStatement(accountId: string, line: string, caller: string, inFull: number, at = now()): D1PreparedStatement {
      return db
        .prepare(
          `WITH open AS (
             SELECT c.id, c.to_number, c.created_at, ROW_NUMBER() OVER (PARTITION BY c.to_number ORDER BY c.created_at DESC) AS nth
             FROM calls c
             WHERE c.account_id = ?1 AND c.direction = 'outbound' AND c.from_number = ?2 AND c.created_at > ?3
               AND json_extract(c.outcome, '$.result') IN (${OPEN_RESULTS.map((r) => `'${r}'`).join(', ')})
               AND NOT EXISTS (SELECT 1 FROM calls d WHERE d.callback_for = c.id AND json_extract(d.outcome, '$.result') = 'done')
               AND NOT EXISTS (
                 SELECT 1 FROM calls d
                 WHERE d.to_number = c.to_number AND d.created_at > c.created_at AND d.account_id = c.account_id
                   AND d.direction = 'outbound' AND json_extract(d.outcome, '$.result') = 'done')),
           heard AS (SELECT id, ROW_NUMBER() OVER (ORDER BY to_number = ?4 DESC, created_at DESC) AS n FROM open WHERE nth = 1)
           SELECT c.id, c.to_number, c.business, c.goal, c.created_at, c.zdr,
             CASE WHEN h.n <= ?5 THEN c.brief END AS brief, CASE WHEN h.n <= ?5 THEN c.outcome END AS outcome
           FROM heard h JOIN calls c ON c.id = h.id
           ORDER BY h.n`,
        )
        .bind(accountId, line, at - CALLBACK_WINDOW_MS, caller, inFull);
    },

    /**
     * One of the tasks an incoming call was offered by name, in full, to bring up mid-call
     * (voice/session.ts open_task): only the call's own account's, and only while its content is kept.
     */
    async offeredTask(callId: string, taskId: string): Promise<TaskInFull | null> {
      return db
        .prepare(
          `SELECT t.id, t.to_number, t.business, t.goal, t.created_at, t.zdr, t.brief, t.outcome
           FROM calls t JOIN calls me ON me.account_id = t.account_id
           WHERE me.id = ?1 AND t.id = ?2 AND t.direction = 'outbound' AND t.purged_at IS NULL`,
        )
        .bind(callId, taskId)
        .first<TaskInFull>();
    },

    /**
     * The unfinished tasks an incoming call was offered (callback_tasks), in the order it heard them,
     * while their content is kept. The ids go as one JSON parameter: D1 binds at most 100, and a busy
     * line offers more tasks than that.
     */
    async offeredTasks(row: Pick<CallRow, 'account_id' | 'callback_tasks'>): Promise<Pick<CallRow, 'id' | 'business' | 'goal'>[]> {
      const ids = row.callback_tasks ? (JSON.parse(row.callback_tasks) as string[]) : [];
      if (!ids.length) return [];
      const { results } = await db
        .prepare(`SELECT id, business, goal FROM calls WHERE account_id = ?1 AND purged_at IS NULL AND id IN (SELECT value FROM json_each(?2))`)
        .bind(row.account_id, JSON.stringify(ids))
        .all<Pick<CallRow, 'id' | 'business' | 'goal'>>();
      const byId = new Map(results.map((r) => [r.id, r]));
      return ids.flatMap((id) => byId.get(id) ?? []);
    },

    /** Callbacks that picked up this call's task. */
    async callbacksFor(id: string): Promise<CallRow[]> {
      const { results } = await db.prepare(`SELECT * FROM calls WHERE callback_for = ? ORDER BY created_at`).bind(id).all<CallRow>();
      return results;
    },

    /**
     * The account's calls, newest first; with olderThan, only the ones placed before that call.
     * List views never return a transcript, so the query leaves it (and the brief) in Postgres and
     * only asks whether the other side ever spoke, which howItEnded needs.
     */
    async list(accountId: string, limit = 20, olderThan?: Pick<CallRow, 'id' | 'created_at'>): Promise<(CallRow & { transcript_has_them: boolean | number })[]> {
      const columns = callListColumns();
      const { results } = await (olderThan
        ? db.prepare(`SELECT ${columns} FROM calls WHERE account_id = ? AND (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT ?`).bind(accountId, olderThan.created_at, olderThan.id, limit)
        : db.prepare(`SELECT ${columns} FROM calls WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`).bind(accountId, limit)
      ).all<CallRow & { transcript_has_them: boolean | number }>();
      return results;
    },

    async dialing(id: string, controlId: string): Promise<void> {
      await db.prepare(`UPDATE calls SET status = 'dialing', telnyx_call_control_id = ? WHERE id = ? AND status = 'queued'`).bind(controlId, id).run();
    },

    async answered(id: string, at = now()): Promise<void> {
      await db.prepare(`UPDATE calls SET status = 'in_progress', answered_at = COALESCE(answered_at, ?) WHERE id = ? AND status IN ('queued','dialing')`).bind(at, id).run();
    },

    /** call4me is about to hang up its side: record why, unless an earlier reason already won, or the other side already hung up (STREAM_STOPPED). */
    async hangingUp(id: string, reason: string): Promise<void> {
      await db
        .prepare(`UPDATE calls SET end_reason = COALESCE(end_reason, ?1) WHERE id = ?2 AND NOT (?1 = ?3 AND hangup_source IS NOT DISTINCT FROM ${OTHER_SIDE})`)
        .bind(reason, id, STREAM_STOPPED)
        .run();
    },

    async saveTranscript(id: string, lines: TranscriptLine[]): Promise<void> {
      await db.prepare(`UPDATE calls SET transcript = ? WHERE id = ?`).bind(JSON.stringify(lines), id).run();
    },

    /**
     * An update the user sent mid-call (voice/session.ts steer), kept after any earlier ones in the
     * call's brief so a callback about its task follows it too (openTaskOf). In the brief it is
     * deleted with the rest of a zero data retention call's content, and never written onto one
     * already deleted.
     */
    async addUpdate(id: string, update: string): Promise<void> {
      await db
        .prepare(`UPDATE calls SET brief = json_set(brief, '$.updates', json_insert(COALESCE(json_extract(brief, '$.updates'), '[]'), '$[#]', ?1)) WHERE id = ?2 AND purged_at IS NULL`)
        .bind(update, id)
        .run();
    },

    /**
     * The written outcome, and for an incoming call the recap found was about one of its offered
     * tasks, that task: filed as its callback in the same write, so the incoming-call email (sent
     * once the outcome is in) never reads the call without it.
     */
    async saveOutcome(id: string, outcome: Outcome, task: Pick<CallRow, 'id' | 'business' | 'goal'> | null = null): Promise<void> {
      // A zero data retention purge that ran while the recap was being written wins: the transcript
      // this outcome was read from is gone, so the summary must not put content back.
      await db
        .prepare(`UPDATE calls SET outcome = ?1, callback_for = COALESCE(?2, callback_for), business = COALESCE(?3, business), goal = COALESCE(?4, goal) WHERE id = ?5 AND purged_at IS NULL`)
        .bind(JSON.stringify(outcome), task?.id ?? null, task?.business ?? null, task?.goal ?? null, id)
        .run();
    },

    /**
     * Terminal state plus billing, exactly once: the status guard makes a second hangup
     * event a no-op, and the ledger ref is the call id.
     */
    async finish(id: string, opts: { status: CallStatus; hangupCause?: string | null; sipHangupCause?: string | null; hangupSource?: string | null; error?: string | null; pricePerMinuteCents: number; at?: number }): Promise<CallRow | null> {
      const endedAt = opts.at ?? now();
      const row = await this.byId(id);
      if (!row || !ACTIVE.includes(row.status)) return row;
      const talkSeconds = row.answered_at ? Math.max(0, Math.round((endedAt - row.answered_at) / 1000)) : 0;
      // Answered, but its audio never reached us: Telnyx couldn't connect the media stream, so the
      // business heard silence until it hung up. That's our failure, not a call that ran.
      const noAudio = opts.status === 'completed' && !!row.answered_at && !row.audio_at;
      // Its audio dropped partway and never came back: the business heard silence until it hung up,
      // or we did. A drop just before a normal hangup is the hangup itself, so it still bills.
      const lostAudio = opts.status === 'completed' && !!row.answered_at && !!row.audio_lost_at && endedAt - row.audio_lost_at >= AUDIO_LOSS_GRACE_MS;
      const status: CallStatus = opts.status === 'completed' && !row.answered_at ? 'no_answer' : noAudio || lostAudio ? 'failed' : opts.status;
      const error = opts.error ?? (noAudio ? 'the call audio never connected' : lostAudio ? 'lost the call audio and could not reconnect it' : null);
      // Only calls that connected and ran normally are billed; our own failures are free. A call
      // never costs more than the credits held for it, even if it ran past its limit.
      const metered = costAt(row, endedAt, opts.pricePerMinuteCents);
      const billed = status === 'completed' && talkSeconds > 0 ? metered.cents : 0;
      const cost = row.hold_cents ? Math.min(billed, row.hold_cents) : billed;
      const r = await db
        .prepare(
          // A hold still open at hangup is billed above; it is closed here too, so the row's totals
          // match the bill (Cody's 37 minutes on hold read as 0 on the account page).
          `UPDATE calls SET status = ?, ended_at = ?, billed_seconds = ?, cost_cents = ?, hangup_cause = COALESCE(?, hangup_cause), sip_hangup_cause = COALESCE(?, sip_hangup_cause), hangup_source = COALESCE(?, hangup_source), error = COALESCE(?, error),
             hold_seconds = ?, hold_since = NULL, end_reason = CASE WHEN end_reason = ? AND COALESCE(?, hangup_source) IS NOT DISTINCT FROM ${OTHER_SIDE} THEN NULL ELSE end_reason END
           WHERE id = ? AND status IN ('queued','dialing','in_progress')`,
        )
        .bind(status, endedAt, talkSeconds, cost, opts.hangupCause ?? null, opts.sipHangupCause ?? null, opts.hangupSource ?? null, error, holdSecondsAt(row, endedAt), STREAM_STOPPED, opts.hangupSource ?? null, id)
        .run();
      if ((r.meta.changes ?? 0) > 0) {
        const ledger = accounts(db);
        if (row.hold_cents) await ledger.post(row.account_id, row.hold_cents, 'release', `release:${id}`, 'hold released');
        const holdMinutes = Math.floor(metered.holdSeconds / 60);
        if (cost > 0)
          await ledger.post(
            row.account_id,
            -cost,
            'call',
            `call:${id}`,
            `${Math.ceil(talkSeconds / 60)} min to ${row.business}${holdMinutes ? `, ${holdMinutes} on hold at half price` : ''}`,
          );
        // For the add-credits email (services/low-balance.ts), unless the on-hold warning already
        // told the user this call was running out (services/low-credits.ts).
        if (row.end_reason === OUT_OF_CREDITS && !row.low_credit_email_sent_at)
          await db.prepare(`UPDATE accounts SET low_balance_refused_at = ? WHERE id = ?`).bind(endedAt, row.account_id).run();
      }
      return this.byId(id);
    },

    /** The call's audio first reached the voice session at `at`. */
    /** Audio reached the voice session: the first time, or again after a drop (audioLost). */
    async audioArrived(id: string, at: number): Promise<void> {
      await db.prepare(`UPDATE calls SET audio_at = COALESCE(audio_at, ?), audio_lost_at = NULL WHERE id = ?`).bind(at, id).run();
    },

    /** The call's audio stream dropped; kept from the first drop until audio flows again. */
    async audioLost(id: string, at: number): Promise<void> {
      await db.prepare(`UPDATE calls SET audio_lost_at = ? WHERE id = ? AND audio_lost_at IS NULL`).bind(at, id).run();
    },

    /** The business put the call on hold at `at`. Not once the call is billed: a start written late (the session's writeHolds) would leave a hold open on it. */
    async holdStarted(id: string, at: number): Promise<void> {
      await db.prepare(`UPDATE calls SET hold_since = ? WHERE id = ? AND hold_since IS NULL AND ended_at IS NULL`).bind(at, id).run();
    },

    /** The hold that started at hold_since ended at `at`. */
    async holdEnded(id: string, at: number): Promise<void> {
      await db
        .prepare(`UPDATE calls SET hold_seconds = hold_seconds + CASE WHEN CAST(ROUND((?1 - hold_since) / 1000.0) AS INTEGER) > 0 THEN CAST(ROUND((?1 - hold_since) / 1000.0) AS INTEGER) ELSE 0 END, hold_since = NULL WHERE id = ?2 AND hold_since IS NOT NULL`)
        .bind(at, id)
        .run();
    },

    /**
     * Up to `want` more minutes for a call still running at `at`, the n-th time it has been
     * extended. Credits already held that its time so far hasn't used (hold minutes bill at half
     * price) pay for them first; only the rest is held from the balance. Returns the minutes
     * granted, 0 when the balance can't cover one.
     */
    async extend(row: Pick<CallRow, 'id' | 'account_id' | 'business' | 'hold_cents'> & Metered, want: number, pricePerMinuteCents: number, n: number, at: number): Promise<number> {
      const funds = await accounts(db).fundsCents(row.account_id);
      const { minutes, cents } = extension(row, want, pricePerMinuteCents, funds, at);
      if (!minutes) return 0;
      if (!cents) return minutes;
      if (!(await accounts(db).hold(row.account_id, cents, `hold:${row.id}:${n}`, `${minutes} more min on hold with ${row.business}`))) return 0;
      await db.prepare(`UPDATE calls SET hold_cents = COALESCE(hold_cents, 0) + ? WHERE id = ?`).bind(cents, row.id).run();
      return minutes;
    },

    /**
     * Its session's limit and price on the call's row (CallRow.limit_at). Whatever the row's status:
     * the session can see the pickup before the row says so, and projections only read live calls.
     */
    async publishLimit(id: string, limitAt: number, pricePerMinuteCents: number): Promise<void> {
      await db.prepare(`UPDATE calls SET limit_at = ?, price_cents = ? WHERE id = ?`).bind(limitAt, pricePerMinuteCents, id).run();
    },

    /**
     * `call`'s credits at today's funds, with the account's other live calls drawing on them at their
     * limits first (projectCredits): never run out for an unmetered account. Another call counts
     * once its session has published its limit and price.
     */
    async projectCredits(call: Projected & Pick<CallRow, 'id' | 'account_id'>, now: number): Promise<Projection> {
      const [funds, { results }] = await Promise.all([
        accounts(db).fundsCents(call.account_id),
        db
          .prepare(`SELECT answered_at, hold_cents, hold_seconds, hold_since, limit_at, price_cents FROM calls WHERE account_id = ? AND status = 'in_progress' AND id != ? AND answered_at IS NOT NULL AND limit_at IS NOT NULL AND price_cents IS NOT NULL`)
          .bind(call.account_id, call.id)
          .all<Pick<CallRow, 'answered_at' | 'hold_cents' | 'hold_seconds' | 'hold_since' | 'limit_at' | 'price_cents'>>(),
      ]);
      return projectCredits(call, results.map(projectedRow).filter((c) => c !== null), funds, now);
    },

    /**
     * A live call's credits as its row last published them, on hold from now on and talking from now
     * on: null before its session published its limit (CallRow.limit_at).
     */
    async creditOutlook(row: CallRow, now: number): Promise<CreditOutlook | null> {
      const call = projectedRow(row);
      if (!call || row.status !== 'in_progress') return null;
      const [holding, talking] = await Promise.all([this.projectCredits({ ...row, ...call, holding: true }, now), this.projectCredits({ ...row, ...call, holding: false }, now)]);
      return { holding, talking };
    },

    /**
     * The call's hold runs out of credits and the call wraps up at `deadline`, as the voice session
     * sees it at `at`, or no longer does (null): queued for the site's cron to email the user
     * (services/low-credits.ts), first at `at`, then moved with each new look until the email goes
     * out. A hold that ends and comes back has cost full price in between, so the deadline seen
     * when it started is no longer the call's. False when it is unchanged, the email already went
     * out or was refused, or the call has ended.
     */
    async lowCredits(id: string, deadline: number | null, at: number): Promise<boolean> {
      const minutes = deadline === null ? null : Math.floor((deadline - at) / 60_000);
      const r = await db
        .prepare(
          `UPDATE calls SET low_credit_at = COALESCE(low_credit_at, ?1), low_credit_deadline_at = ?2, low_credit_minutes = COALESCE(?3, low_credit_minutes)
           WHERE id = ?4 AND status = 'in_progress' AND low_credit_email_sent_at IS NULL AND low_credit_email_rejected_at IS NULL
             AND low_credit_deadline_at IS DISTINCT FROM ?2 AND (low_credit_at IS NOT NULL OR ?2 IS NOT NULL)`,
        )
        .bind(at, deadline, minutes, id)
        .run();
      return (r.meta.changes ?? 0) > 0;
    },

    async block(number: string, reason: string): Promise<void> {
      await db.prepare(`INSERT OR IGNORE INTO blocked_numbers (number, reason, created_at) VALUES (?, ?, ?)`).bind(number, reason, now()).run();
    },

    // ---- mid-call questions

    async ask(callId: string, question: string): Promise<string> {
      const id = `q_${newId(12)}`;
      await db.prepare(`INSERT INTO call_questions (id, call_id, question, asked_at) VALUES (?, ?, ?, ?)`).bind(id, callId, question, now()).run();
      return id;
    },

    async questions(callId: string): Promise<Question[]> {
      const { results } = await db.prepare(`SELECT id, question, answer, asked_at, answered_at FROM call_questions WHERE call_id = ? ORDER BY asked_at`).bind(callId).all<Question>();
      return results;
    },

    /**
     * Records the answer to a question, or a new answer to one already answered while the call is
     * live (a newer verification code), with the answer it replaces. Refusing a second answer left
     * the newer code with the user's agent while the business waited.
     */
    async answer(accountId: string, callId: string, questionId: string, answer: string): Promise<Question & { previous: string | null }> {
      const call = await this.forAccount(accountId, callId);
      if (!ACTIVE.includes(call.status)) throw new CallError('the call has already ended');
      const before = await db.prepare(`SELECT answer FROM call_questions WHERE id = ? AND call_id = ?`).bind(questionId, callId).first<{ answer: string | null }>();
      if (!before) throw new CallError('no question with that id on this call', 404);
      if (before.answer !== answer) await db.prepare(`UPDATE call_questions SET answer = ?, answered_at = ? WHERE id = ? AND call_id = ?`).bind(answer, now(), questionId, callId).run();
      const q = (await db.prepare(`SELECT id, question, answer, asked_at, answered_at FROM call_questions WHERE id = ?`).bind(questionId).first<Question>())!;
      return { ...q, previous: before.answer };
    },
  };
}
