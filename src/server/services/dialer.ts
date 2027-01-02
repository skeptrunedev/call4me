import { newId, now } from '../lib/ids';
import type { Idempotency } from '../lib/idempotency';
import { hmacHex } from '../lib/keys';
import { callingCode, checkDialable, type PhoneCheck } from '../lib/phone';
import { destinationPrice, zdrPrice } from '../lib/rates';
import { callEnded, telnyx, TelnyxError } from '../lib/telnyx';
import { backOfficeInstructions, callInstructions, inboundBackOfficeInstructions, inboundInstructions } from '../voice/prompt';
import { numbersToRead } from '../voice/number-guard';
import { principalNames } from '../voice/person-guard';
import type { SessionSetup } from '../voice/session';
import { sessionFor } from '../voice/stub';
import { voicemailRuleText } from '../voice/voicemail-rule';
import type { Voice } from '../voice/voices';
import { accounts, fundsOf, type Account } from './accounts';
import { answeringAccountId, NumberError, numbers, ringablePhone } from './numbers';
import { profileOf, profiles } from './profiles';
import { accentOf, answeringInstructionsOf, assistantNameOf, namePronunciationOf, voiceOf, type Profile, type Surface } from './intake';
import { calls, CallError, LIMITS, likelyTask, localTimeIn, openTaskOf, SECRET_MASK, todayUtc, zdrOf, type Brief, type CallRow, type OfferedTask, type Outcome, type PlaceCallInput, type TaskInFull } from './calls';
import { analytics } from './analytics';
import { channelOfSurface, recordEvent } from './events';
import { errorText } from '../lib/errors';
import { topUpNow } from './auto-topups';

export { VOICES, type Voice } from '../voice/voices';

/** The carrier refusing an own number as caller ID: a 503 (international spoofing), no route for it, or an invalid or unverified origination number. */
const ownNumberRefused = (err: unknown) => err instanceof TelnyxError && (err.status === 503 || /\b(?:PE5|D35|D51)\b|no routes found|origination number/i.test(err.detail));

/**
 * Countries whose operators drop a call from abroad that shows one of the country's own numbers,
 * after it rings out, where no fallback sees it: Sweden, mobile numbers since March 2025 unless the
 * phone is roaming abroad and fixed numbers since November 2024 (PTS, PTSFS 2024:2). Hugo's calls
 * from his verified Swedish mobile to a Swedish mobile ended at once, SIP 403 (2026-12-03). A call
 * there goes out from a call4me number instead; elsewhere the user's own number still shows.
 * Jordan from our calls, no published rule found: four from a verified Jordanian mobile to three
 * mobiles were refused within 2s, SIP 480, minutes after a US number got through (2027-01-02).
 */
const DROPS_OWN_NUMBERS_FROM_ABROAD = new Set(['SE', 'JO']);
const droppedFromAbroad = (own: string, to: Extract<PhoneCheck, { ok: true }>) => {
  const p = checkDialable(own);
  return DROPS_OWN_NUMBERS_FROM_ABROAD.has(to.country) && p.ok && p.country === to.country;
};

export const pricePerMinute = (env: Env) => Number(env.PRICE_PER_MINUTE_CENTS || 25);

/**
 * What a call to `to` costs per minute from caller ID `from` (none yet: the free US number): its
 * destination's own price for that caller ID and kind of number (lib/rates.ts), else the standard one.
 */
export function pricePerMinuteTo(env: Env, to: string, from?: string | null): number {
  const p = checkDialable(to);
  if (!p.ok) return pricePerMinute(env);
  const origin = from ? checkDialable(from) : null;
  return destinationPrice(p, origin?.ok ? origin : null) ?? pricePerMinute(env);
}

/**
 * The per-minute price a call is billed at: by destination and caller ID when we placed it, the
 * standard one for a call that came in, and 1.5x either with zero data retention (services/zdr.ts).
 */
export const callPrice = (env: Env, row: Pick<CallRow, 'direction' | 'to_number' | 'from_number' | 'zdr'>) =>
  zdrPrice(row.direction === 'outbound' ? pricePerMinuteTo(env, row.to_number, row.from_number) : pricePerMinute(env), row.zdr);

/**
 * Whether keypad presses on a call with `other` should be tones in the audio: anywhere but a +1
 * number, since some international routes drop Telnyx's RFC 2833 key events (voice/dtmf.ts).
 */
function inbandKeysFor(other: string): boolean {
  const p = checkDialable(other);
  return p.ok && !p.home;
}

/** Telnyx's media stream for a call, on the voice Worker's own host (src/server/voice/worker.ts). */
export async function streamUrl(env: Env, callId: string): Promise<string> {
  return `wss://${env.VOICE_HOST}/voice/stream/${callId}/${await hmacHex(env.STREAM_SECRET, callId)}`;
}

/**
 * A voice Worker deploy resets every call session (scripts/deploy-voice.sh). The deploy locks
 * only once no call is up, and the call's row is already written when this runs, so either the
 * deploy sees this call and backs off, or this call sees the lock. A call that sees the lock is
 * refused on the spot instead of waiting it out: the wait lived in the request that placed the
 * call, and a request can end before a deploy does, which left the call queued for good with its
 * hold taken (call_mrdx09t3kusxru6l). The lock expires on its own if a deploy dies.
 */
export class VoiceDeployLocked extends Error {
  constructor(readonly retryInSeconds: number) {
    super(`voice deploy in progress, retry in about ${retryInSeconds}s`);
  }
}

export async function assertVoiceUnlocked(db: D1Database, at = Date.now()): Promise<void> {
  const locked = voiceDeployLock(await voiceLockStatement(db).first<{ locked_until: number }>(), at);
  if (locked) throw locked;
}

/** The deploy's lock, to read in the batch that writes a call's row, after the row. */
export const voiceLockStatement = (db: D1Database) => db.prepare(`SELECT locked_until FROM voice_deploys WHERE id = 1`);

/** The lock voiceLockStatement read, while it still holds. */
export function voiceDeployLock(row: { locked_until: number } | null | undefined, at = Date.now()): VoiceDeployLocked | null {
  return row && row.locked_until > at ? new VoiceDeployLocked(Math.ceil((row.locked_until - at) / 1000)) : null;
}

/** How long an outbound call may sit queued before it can only be an orphan: dialing takes seconds. */
export const NEVER_DIALED_MS = 5 * 60_000;

/**
 * Fails outbound calls still queued, with no carrier call, long after they were placed, releasing
 * their holds. Placing a call either dials it or fails it, so one left behind means the request
 * that placed it ended mid-way; the cron sweeps them so none stays queued, holding credits and
 * looking live to the voice deploy.
 */
export async function failNeverDialed(env: Env, at = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT id, direction, to_number, from_number, zdr FROM calls WHERE status = 'queued' AND telnyx_call_control_id IS NULL AND created_at < ?`,
  )
    .bind(at - NEVER_DIALED_MS)
    .all<Pick<CallRow, 'id' | 'direction' | 'to_number' | 'from_number' | 'zdr'>>();
  const db = calls(env.DB);
  for (const row of results) {
    await db.finish(row.id, { status: 'failed', error: 'never dialed: the request placing it ended before it dialed', pricePerMinuteCents: callPrice(env, row), at });
  }
  return results.length;
}

/** How long a call the carrier started may look live before the sweep asks the carrier whether it still is. */
export const LOST_AFTER_MS = 10 * 60_000;

/**
 * Ends calls the carrier started that still look live here long after, once the carrier says they
 * are over: their hangup never reached us (it came before the call row existed, or was lost), so
 * they would hold credits and look live to the voice deploy forever. They end unbilled, since
 * without the hangup the talk time isn't known.
 *
 * One still dialing is hung up and ended whatever the carrier says: nothing rings past its timeout
 * (40s out, seconds to answer one coming in), so LOST_AFTER_MS on it was never answered, or its
 * answer never reached us or the voice session, and nobody of ours is on it either way. Telnyx kept
 * answering is_alive true for call_fy0xpa05is539pzm (Dec 15) an hour after its ring timed out, with
 * no initiated, answered or hangup event ever sent, and the row sat dialing all that time, holding
 * the account's credits and keeping the voice deploy waiting.
 */
export async function settleLost(env: Env, at = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT id, direction, status, to_number, from_number, zdr, telnyx_call_control_id FROM calls WHERE status IN ('dialing', 'in_progress') AND telnyx_call_control_id IS NOT NULL AND created_at < ?`,
  )
    .bind(at - LOST_AFTER_MS)
    .all<Pick<CallRow, 'id' | 'direction' | 'status' | 'to_number' | 'from_number' | 'zdr' | 'telnyx_call_control_id'>>();
  const db = calls(env.DB);
  const carrier = telnyx(env);
  let settled = 0;
  for (const row of results) {
    const dialing = row.status === 'dialing';
    try {
      if (dialing) await carrier.hangup(row.telnyx_call_control_id!);
      else if (await carrier.callAlive(row.telnyx_call_control_id!)) continue;
    } catch (err) {
      // A call the carrier no longer knows is over, as hangup wanted.
      if (!(dialing && err instanceof TelnyxError && err.status === 404)) {
        console.error(dialing ? 'hanging up a lost call failed' : 'checking a lost call failed', row.id, errorText(err));
        continue;
      }
    }
    const error = dialing ? 'the carrier never said this call was answered or over, long past its ring; call4me hung it up' : 'the carrier ended this call without our hearing its hangup';
    await db.finish(row.id, { status: 'failed', error, pricePerMinuteCents: callPrice(env, row), at });
    settled++;
  }
  return settled;
}

/** Who call4me works for on the account's calls. */
function ownerName(account: Account, profile: Profile): string {
  return profile.full_name || account.display_name || 'the account owner';
}

/**
 * Who can be patched into a call: the account's owner, or the person the call named to join in their
 * place (connect_name). Their phone is E.164, or null when there's none to ring.
 */
function personFor(origin: string, account: Account, profile: Profile, phone: string | null, from: string, connectWhen: string | null = null, listenIn = false, name: string | null = null): NonNullable<SessionSetup['person']> {
  return { name: name || ownerName(account, profile), phone, from, webhookUrl: `${origin}/webhooks/telnyx`, connectWhen, listenIn };
}

/**
 * Throws IdempotentReplay instead when `execution.idempotency` names a key an earlier request
 * already placed a call with (calls.create).
 */
export async function placeCall(
  env: Env,
  origin: string,
  account: Account,
  input: PlaceCallInput & { voice?: Voice },
  surface: Surface = 'agents',
  execution: { unattended?: boolean; idempotency?: Idempotency; channel?: string } = {},
): Promise<CallRow> {
  // Held at the destination's price; billed by the caller ID the call goes out from (callPrice).
  let price = zdrPrice(pricePerMinuteTo(env, input.to, input.from), zdrOf(account, input));
  const db = calls(env.DB);
  const channel = execution.channel ?? channelOfSurface(surface);
  // A call refused for its balance on an account with auto top-up charges the saved card now and
  // goes ahead, instead of waiting for the cron (services/auto-topups.ts).
  const created = await db.create(account, input, price, surface, execution.idempotency, channel).catch(async (err: unknown) => {
    if (!(err instanceof CallError && err.status === 402)) throw err;
    if (await topUpNow(env, account.id)) {
      await recordEvent(env, { accountId: account.id, name: 'call_auto_topup', surface: channel, props: { succeeded: true, channel } });
      return db.create(account, input, price, surface, execution.idempotency, channel);
    }
    await recordEvent(env, { accountId: account.id, name: 'call_auto_topup', surface: channel, props: { succeeded: false, channel } });
    throw err;
  });
  const { call, secrets, to, personPhone, personName } = created;
  let controlId: string | null = null;
  const brief = JSON.parse(call.brief) as Brief;
  if (!account.display_name) await accounts(env.DB).setDisplayName(account.id, brief.on_behalf_of);

  try {
    await assertVoiceUnlocked(env.DB);
    const n = numbers(env);
    // Sets the call up for one caller ID and dials: who callbacks reach and the price depend on it.
    const dialFrom = async (caller: { number: string; own: boolean }): Promise<string> => {
      const from = caller.number;
      price = zdrPrice(pricePerMinuteTo(env, call.to_number, from), call.zdr);
      // The user's phone always rings from a call4me number, never from their own.
      const ring = caller.own ? (await n.callerId(account, to)).number : from;
      await env.DB.prepare(`UPDATE calls SET from_number = ?, ring_number = ? WHERE id = ?`).bind(from, caller.own ? ring : null, call.id).run();
      const profile = await profiles(env.DB).get(account.id);
      const person = personFor(origin, account, profile, personPhone, ring, brief.connect_when ?? null, brief.listen_in ?? false, personName);
      const cb = {
        onBehalfOf: brief.on_behalf_of,
        business: call.business,
        goal: call.goal,
        // Secrets were masked in the stored brief; the caller gets the real values.
        facts: secrets.reduce((f, sec) => f.replace(`${sec.label}: ${SECRET_MASK}`, `${sec.label}: ${sec.value} (share only when they ask to verify the account)`), brief.facts),
        flexibility: brief.flexibility,
        // Callbacks come to the number the user named, else to the number the business saw: a
        // call4me number answers and takes a message, the user's own number rings the user.
        callbackNumber: brief.callback_number ?? from,
        callbackRingsOwner: !brief.callback_number && caller.own,
        localTime: localTimeIn(brief.timezone),
        today: todayUtc(),
        owner: ownerName(account, profile),
        joiner: person.name,
        assistantName: brief.caller_name || assistantNameOf(profile),
        accent: brief.accent || accentOf(profile),
        ownerPronunciation: namePronunciationOf(profile),
        callingAs: brief.calling_as ?? null,
        home: callingCode(call.to_number),
        announceAi: brief.announce_ai === true,
        connectWhen: brief.connect_when ?? null,
        ownerReachable: Boolean(person.phone),
        unattended: execution.unattended,
        voice: input.voice ?? voiceOf(profile),
      };
      const stream = await streamUrl(env, call.id);
      const setup: SessionSetup = {
        callId: call.id,
        streamUrl: stream,
        person,
        principals: principalNames([cb.onBehalfOf, cb.owner, person.name], [cb.assistantName, cb.callingAs]),
        unattended: execution.unattended,
        instructions: callInstructions(cb),
        backOffice: backOfficeInstructions(cb),
        voice: cb.voice,
        maxSeconds: brief.max_minutes * 60,
        waitForPersonSeconds: brief.wait_for_person_seconds ?? null,
        pricePerMinuteCents: price,
        redact: secrets.map((sec) => sec.value),
        inbandKeys: inbandKeysFor(call.to_number),
        zdr: call.zdr === 1,
        voicemailRule: voicemailRuleText(cb.goal, cb.facts, cb.flexibility),
        numbers: numbersToRead([cb.goal, cb.facts, cb.flexibility], [cb.callbackNumber]),
      };
      const session = sessionFor(env, call.id);
      await session.fetch('https://session/setup', { method: 'POST', body: JSON.stringify(setup) });
      const placed = await telnyx(env).dial({
        to: call.to_number,
        from,
        webhookUrl: `${origin}/webhooks/telnyx`,
        streamUrl: stream,
        callId: call.id,
        // The session enforces the call's own limit, which a hold can extend; Telnyx's is the ceiling.
        timeLimitSecs: LIMITS.maxMinutes * 60,
      });
      await db.dialing(call.id, placed);
      await session.fetch('https://session/control', { method: 'POST', body: JSON.stringify({ controlId: placed }) });
      return placed;
    };
    let requested = await n.callerId(account, to, input.from);
    if (requested.own && droppedFromAbroad(requested.number, to)) {
      console.warn('own number would be dropped from abroad; calling from a call4me number', call.id, to.country);
      requested = await n.callerId(account, to, null, false);
    }
    try {
      controlId = await dialFrom(requested);
    } catch (err) {
      // The carrier may refuse the user's own number as caller ID where a call4me number goes
      // through: Telnyx presents verified numbers to some European destinations only on a best
      // effort (Tassos's Greek and Leonardo's Belgian numbers, calling in their own countries,
      // got PE5). Place the call from a call4me number instead of failing it.
      if (!(requested.own && ownNumberRefused(err))) throw err;
      console.warn('own number refused as caller ID; calling from a call4me number', call.id, requested.number, String(err));
      controlId = await dialFrom(await n.callerId(account, to, null, false));
    }
  } catch (err) {
    // The full carrier error stays on the call row for debugging; the agent gets the short version.
    console.error('place call failed', call.id, errorText(err));
    await recordEvent(env, { accountId: account.id, name: 'call_failed', surface: channel, props: { call_id: call.id, channel, reason: dialFailureReason(err) } });
    await db.finish(call.id, { status: 'failed', error: String(err), pricePerMinuteCents: price });
    // Refused before the carrier took it, the call was never placed, so a retry with its key places it.
    if (!controlId && execution.idempotency) await db.releaseIdempotencyKey(call.id);
    // Said for the agent already ("your free call4me number is still being set up..."), not a carrier refusal.
    if (err instanceof NumberError) throw new CallError(`could not place the call (${call.id}): ${err.message}`, err.status, call.id);
    if (err instanceof VoiceDeployLocked) {
      throw new CallError(`could not place the call (${call.id}): call4me is updating its phone service. nothing was charged; place it again in about ${err.retryInSeconds} seconds.`, 503, call.id, err.retryInSeconds);
    }
    // Refusals for the destination itself never clear on a retry; agents kept retrying Swiss mobiles.
    if (err instanceof TelnyxError && /\b(?:D11)\b|destination number is invalid/i.test(err.detail)) {
      throw new CallError(`could not place the call (${call.id}): the carrier says ${call.to_number} isn't a valid number. nothing was charged; check the number before trying again.`, 422, call.id);
    }
    if (err instanceof TelnyxError && /\b(?:D13|D24|PE5)\b|no routes found|destination rate limit|whitelisted countries/i.test(err.detail)) {
      throw new CallError(`could not place the call (${call.id}): call4me can't reach ${call.to_number} yet; calls to that country or network aren't supported. nothing was charged, and trying again won't change it.`, 422, call.id);
    }
    // A blocked prefix (premium-rate and other special-rate ranges) fails every time, so a retry is
    // no use: kaze.no.kurai's agent dialed Energía XXI on a Spanish +34 80x number, got "try again
    // shortly", and only got through on the company's +34 9 number by finding it itself
    // (call_njc7l6z9w4i8tytb, Dec 21).
    if (err instanceof TelnyxError && /\bD41\b|prefix that is forbidden/i.test(err.detail)) {
      throw new CallError(`could not place the call (${call.id}): the carrier blocks calls to ${call.to_number}'s prefix, which is kept for premium-rate and other special-rate numbers. nothing was charged, and trying again won't change it; find another number for the business, such as its regular landline or mobile.`, 422, call.id);
    }
    if (err instanceof TelnyxError && /\bD1\b|channel limit/i.test(err.detail)) {
      throw new CallError(`could not place the call (${call.id}): call4me has too many calls up at once right now. nothing was charged; place it again in about a minute, one call at a time.`, 503, call.id);
    }
    throw new CallError(`could not place the call (${call.id}): the phone carrier refused it. nothing was charged; try again shortly.`, 502, call.id);
  }
  // No category: some (doctor, dentist) are health information, which ad platforms must not get.
  await analytics(env).track(account, [{ name: 'call_placed', params: { surface, channel, call_id: call.id, scheduled: execution.unattended ? 1 : 0 } }]);
  return (await db.byId(call.id))!;
}

/** A coarse failure bucket for analytics; never the carrier detail or destination. */
function dialFailureReason(err: unknown): string {
  if (err instanceof VoiceDeployLocked) return 'voice_deploy_lock';
  if (err instanceof NumberError) return 'number';
  if (err instanceof TelnyxError) {
    if (/\bD11\b|destination number is invalid/i.test(err.detail)) return 'invalid_number';
    if (/\bD13|D24|PE5\b|no routes found|destination rate limit|whitelisted countries/i.test(err.detail)) return 'unsupported_destination';
    if (/\bD41\b|prefix that is forbidden/i.test(err.detail)) return 'forbidden_prefix';
    if (/\bD1\b|channel limit/i.test(err.detail)) return 'rate_limited';
    return 'carrier_refused';
  }
  return 'other';
}

/**
 * The minutes a callback holds credits for up front: an outbound call's default, not the whole
 * balance, which left nothing for the account's other calls (Raghav's $50 top-up was all held by
 * one callback while his agent placed more). Holds and a live conversation extend it as they do
 * an outbound call's.
 */
export const callbackMinutes = (balanceCents: number, priceCents: number) => Math.min(LIMITS.defaultMinutes, Math.floor(balanceCents / priceCents));

/**
 * How many open tasks an incoming call is told in full, the caller's own number's first: a brief runs
 * to 3,400 characters at the median. Any others go to its back office by name, to bring up the one
 * the caller turns out to be about (call-store.ts openTasksStatement, voice/prompt.ts ListedTask).
 */
const TASKS_IN_FULL = 3;

/** The rows one statement of a D1 batch read. */
const rowsOf = <T>(read: D1Result) => read.results as T[];

/**
 * Someone called an account's number, usually a business calling back. Answer with a
 * message-taking brief that knows what this number called about recently.
 *
 * Callers hang up about 3s into the ringing (two on prod did, at 3.0s and 3.4s, while we took
 * 2.5-3.9s to pick up), and each D1 round trip from the edge costs about 0.1s: what the answer
 * needs is read in one batch, the hold, the row and the deploy lock go in another, all while the
 * voice session comes up and dials GPT-Live. Only the session's start waits for all of it, and the
 * answer only for its socket (prewarmLive), so the greeting still plays the moment we pick up.
 */
export async function answerInbound(env: Env, origin: string, opts: { controlId: string; from: string; to: string }): Promise<void> {
  const id = `call_${newId()}`;
  const session = sessionFor(env, id);
  // The call's session is a new Durable Object, whose first request waits on a global uniqueness
  // check (a few hundred ms), and GPT-Live's socket takes 0.1-0.7s more to open: both start now,
  // under the reads. Should the session not get this, the prewarm dials its own.
  const preconnect = session.fetch('https://session/preconnect', { method: 'POST' }).catch((err) => console.warn('preconnect failed', id, String(err)));
  let pickedUp = false;
  // A call turned away rings out on their end with nothing on ours: Muli's mother-in-law called his
  // number back 12 times in 8 minutes after his credits ran out, and none of it showed up anywhere.
  // Logged with the account and why, never the numbers, in the account= shape the watcher reads.
  const refuse = async (reason: string, accountId: string | null = null) => {
    console.log(`inbound refused account=${accountId ?? 'none'}: ${reason}`);
    await telnyx(env).reject(opts.controlId);
    // Nor does its owner hear of it, unless we email them (services/low-balance.ts). Recorded even
    // while calls in progress hold the credits: they may spend them, and pstatev94's four calls did,
    // with two callers turned away meanwhile that nothing recorded (Dec 10). The email waits for
    // those calls to end, and is called off if the credits came back.
    if (reason === 'not enough credits' && accountId) {
      await env.DB.prepare(`UPDATE accounts SET low_balance_refused_at = ?1, low_balance_inbound_at = ?1 WHERE id = ?2`).bind(now(), accountId).run();
    }
  };
  try {
    const [accountId, blocked] = await Promise.all([
      answeringAccountId(env.DB, opts.to, opts.from),
      env.DB.prepare(`SELECT 1 FROM blocked_numbers WHERE number = ?`).bind(opts.from).first(),
    ]);
    if (!accountId || blocked) {
      await refuse(blocked ? 'blocked caller' : 'number not on an account', accountId);
      return;
    }
    const db = calls(env.DB);
    const [accountRead, balanceRead, profileRead, openRead, recentRead, earlierRead, verifiedRead, latestRead] = await env.DB.batch([
      accounts(env.DB).byIdStatement(accountId),
      accounts(env.DB).balanceStatement(accountId),
      profiles(env.DB).getStatement(accountId),
      db.openTasksStatement(accountId, opts.to, opts.from, TASKS_IN_FULL),
      // A callback only knows the calls placed from the number it rang, and answers as they were made:
      // an account calling for several companies gives each its own number.
      env.DB.prepare(
        `SELECT business, goal, outcome, created_at, to_number = ?3 AS theirs, zdr FROM calls WHERE account_id = ?1 AND direction = 'outbound' AND from_number = ?2 AND answered_at IS NOT NULL AND purged_at IS NULL ORDER BY theirs DESC, created_at DESC LIMIT 5`,
      ).bind(accountId, opts.to, opts.from),
      env.DB.prepare(`SELECT business, zdr FROM calls WHERE account_id = ? AND to_number = ? AND purged_at IS NULL ORDER BY created_at DESC LIMIT 1`).bind(accountId, opts.from),
      env.DB.prepare(`SELECT 1 FROM verified_numbers WHERE account_id = ? AND phone_number = ? AND status = 'verified'`).bind(accountId, opts.from),
      env.DB.prepare(`SELECT brief FROM calls WHERE account_id = ? AND direction = 'outbound' AND from_number = ? AND purged_at IS NULL ORDER BY (to_number = ?) DESC, created_at DESC LIMIT 1`).bind(accountId, opts.to, opts.from),
    ]);
    const [account] = rowsOf<Account>(accountRead);
    // The least answering costs: a callback about a task placed with zero data retention costs more (below).
    const leastPrice = zdrPrice(pricePerMinute(env), account?.zdr ?? 0);
    const balance = rowsOf<{ b: number }>(balanceRead)[0]?.b ?? 0;
    let funds = account ? fundsOf(account, balance) : 0;
    // Short of a minute with auto top-up on: charge the saved card while it rings, then answer.
    if (account && account.answer_calls === 1 && funds < leastPrice && (await topUpNow(env, account.id))) funds = fundsOf(account, await accounts(env.DB).balanceCents(account.id));
    // An account that turned off incoming calls has every one turned away, its owner's own phone
    // included, before anything is held or written.
    if (!account || account.answer_calls !== 1 || funds < leastPrice) {
      await refuse(!account ? 'number not on an account' : account.answer_calls !== 1 ? 'incoming calls turned off' : 'not enough credits', accountId);
      return;
    }
    const owner = account.display_name || 'the person you reached';
    const profile = profileOf(rowsOf<{ fields: string }>(profileRead)[0]);
    // The owner ringing their own call4me number from their own phone is not a business calling
    // back: David Aviles called his to ask about his Kaiser call and was answered as Kaiser, its one
    // open task. Their phone is the one in their profile, or one they verified on the account.
    const savedPhone = profile.phone?.trim() ? checkDialable(profile.phone) : null;
    const ownerCalling = (savedPhone?.ok && savedPhone.e164 === opts.from) || rowsOf(verifiedRead).length > 0;
    // A business calling back after a voicemail gets the original task finished, not a message taken.
    // Only a call from the number a task went to is that task's callback from the start (likelyTask);
    // any other caller is offered the tasks, and the recap files it under the one it was about.
    // The first few are told in full (openTasksStatement gives them their briefs); the rest by name.
    const offered = ownerCalling ? [] : rowsOf<OfferedTask>(openRead);
    const tasks = offered.slice(0, TASKS_IN_FULL) as TaskInFull[];
    const likely = likelyTask(tasks, opts.from);
    // Zero data retention when the account has it on, or when a task this call may finish was placed
    // with it (services/zdr.ts): what was kept private on the first call stays private on its callback.
    const zdr = account.zdr === 1 || tasks.some((t) => t.zdr === 1) ? 1 : 0;
    const price = zdrPrice(pricePerMinute(env), zdr);
    if (funds < price) {
      await refuse('not enough credits', accountId);
      return;
    }
    // A call kept private lends nothing to one that isn't: not its summary, not its business's name.
    const keeps = (r: { zdr: number }) => zdr === 1 || r.zdr !== 1;
    const recent = rowsOf<{ business: string; goal: string; outcome: string | null; created_at: number; theirs: number; zdr: number }>(recentRead).filter(keeps);
    const [earlier] = rowsOf<{ business: string; zdr: number }>(earlierRead).filter(keeps);
    // The tasks told by name only: one placed with zero data retention lends a call without it nothing, as above.
    const listed = offered.slice(TASKS_IN_FULL).filter(keeps);

    // Credits up front here too: the callback holds what it may cost before it is answered.
    const maxMinutes = callbackMinutes(funds, price);
    const holdCents = maxMinutes * price;
    // A callback on a known task carries that task's brief, so its recap is judged against the goal.
    const likelyBrief = likely ? (JSON.parse(likely.brief) as Brief) : null;
    // Who answers: the identity of the call being returned, else of the latest call placed from this number.
    const [latest] = rowsOf<{ brief: string }>(latestRead);
    const identity: Pick<Brief, 'caller_name' | 'calling_as' | 'accent'> = likelyBrief ?? (latest ? (JSON.parse(latest.brief) as Brief) : {});
    const brief: Brief = likelyBrief
      ? { ...likelyBrief, max_minutes: maxMinutes }
      : { on_behalf_of: owner, facts: '', flexibility: '', timezone: null, max_minutes: maxMinutes, caller_name: identity.caller_name ?? null, calling_as: identity.calling_as ?? null, accent: identity.accent ?? null };
    // The hold and the row commit together, as an outbound call's do (calls.create): the row is
    // written only if the hold was. The deploy's lock is read after the row, in the same transaction.
    const [[hold, , lockRead], ringable] = await Promise.all([
      env.DB.batch([
        accounts(env.DB).spendStatement(account.id, holdCents, 'hold', `hold:${id}`, `up to ${maxMinutes} min callback`),
        env.DB.prepare(
          `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, telnyx_call_control_id, hold_cents, callback_for, callback_tasks, zdr, created_at)
           SELECT ?, ?, 'inbound', ?, ?, ?, ?, ?, 'dialing', ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger WHERE ref = ?)`,
        ).bind(
          id,
          account.id,
          opts.from,
          opts.to,
          ownerCalling ? `${owner} (your own phone)` : likely?.business ?? earlier?.business ?? 'incoming call',
          ownerCalling ? 'answer the owner calling from their own phone' : likely?.goal ?? (tasks.length ? 'finish an unfinished task, or take a message' : 'take the call and a message'),
          JSON.stringify(brief),
          opts.controlId,
          holdCents,
          likely?.id ?? null,
          tasks.length ? JSON.stringify([...tasks, ...listed].map((t) => t.id)) : null,
          zdr,
          now(),
          `hold:${id}`,
        ),
        voiceLockStatement(env.DB),
      ]),
      ringablePhone(env.DB, account.id, profile.phone),
    ]);
    if (!hold.meta.changes) {
      await refuse('not enough credits', accountId);
      return;
    }
    const locked = voiceDeployLock(rowsOf<{ locked_until: number }>(lockRead)[0]);
    if (locked) {
      // Mid-deploy a session can't hold the call; the business can call back in a few minutes.
      await refuse('voice deploy', accountId);
      await db.finish(id, { status: 'failed', error: String(locked), pricePerMinuteCents: price });
      return;
    }
    // Asked for a number, the line gives the one the returned call named, else the owner's own phone
    // (a company line keeps its own number), else the number they rang.
    const ownPhone = profile.phone?.trim() && !identity.calling_as ? checkDialable(profile.phone) : null;
    const callbackNumber = likelyBrief?.callback_number ?? (ownPhone?.ok ? ownPhone.e164 : opts.to);
    // Answered calls are recorded unless zero data retention is on, and the line says so when asked.
    const recorded = zdr !== 1;
    // openTasksStatement put the one placed to this caller's number, the likely one, first.
    const open = tasks.map((t) => openTaskOf(t, opts.from));
    // Asked for a person, the line rings whoever the returned call named to join (connect_number), else the owner.
    const joinPhone = likelyBrief?.connect_number ?? ringable;
    const joinName = likelyBrief?.connect_name ?? null;
    const setup: SessionSetup = {
      callId: id,
      instructions: inboundInstructions({
        owner,
        recorded,
        ownerReachable: Boolean(joinPhone),
        joiner: joinName ?? undefined,
        assistantName: identity.caller_name || assistantNameOf(profile),
        accent: identity.accent || accentOf(profile),
        ownerPronunciation: namePronunciationOf(profile),
        callingAs: identity.calling_as ?? null,
        callbackNumber,
        tasks: open,
        likely: Boolean(likely),
        moreTasks: listed.length > 0,
        ownerCalling,
        localTime: localTimeIn(likelyBrief?.timezone ?? null),
        today: todayUtc(),
        standing: answeringInstructionsOf(profile),
        recent: recent.map((r) => ({
          business: r.business,
          goal: r.goal,
          summary: r.outcome ? (JSON.parse(r.outcome) as Outcome).summary : null,
          when: new Date(r.created_at).toISOString().slice(0, 10),
          theirs: Boolean(r.theirs),
        })),
      }),
      backOffice: inboundBackOfficeInstructions(
        owner,
        open,
        answeringInstructionsOf(profile),
        Boolean(joinPhone),
        listed.map((t, i) => ({ n: tasks.length + i + 1, business: t.business, when: new Date(t.created_at).toISOString().slice(0, 10), goal: t.goal })),
      ),
      taskLookup: listed.length ? { first: tasks.length + 1, ids: listed.map((t) => t.id) } : undefined,
      inbandKeys: inbandKeysFor(opts.from),
      // Whoever called hears the key go in (a collect call's "press 1 to accept"): send_dtmf alone is silent to a person.
      keyBeep: true,
      person: personFor(origin, account, profile, joinPhone, opts.to, null, false, joinName),
      principals: principalNames([owner, joinName], [identity.caller_name || assistantNameOf(profile), identity.calling_as]),
      voice: voiceOf(profile),
      maxSeconds: maxMinutes * 60,
      pricePerMinuteCents: price,
      controlId: opts.controlId,
      answering: true,
      // Nobody's agent is watching a call that comes in: 3 of 97 questions asked on them in 60 days
      // were ever answered, and waiting two minutes on one lost callers (call_7zalwing5sohmu6t).
      unattended: true,
      streamUrl: await streamUrl(env, id),
      zdr: zdr === 1,
      numbers: numbersToRead(open.flatMap((t) => [t.goal, t.facts, t.flexibility, ...t.updates]), [callbackNumber]),
    };
    // The dial is under way before the setup reaches the session.
    await preconnect;
    try {
      await session.fetch('https://session/setup', { method: 'POST', body: JSON.stringify(setup) });
      // Open the voice session while it still rings, so whoever called hears the greeting as soon
      // as we pick up instead of silence. This waits for the session's socket, not its start: GPT-Live
      // starts it while Telnyx picks up, which takes longer. A failed open just answers.
      await session.fetch('https://session/prewarm', { method: 'POST' }).catch((err) => console.warn('prewarm failed', id, String(err)));
      await telnyx(env).answer(opts.controlId, { webhookUrl: `${origin}/webhooks/telnyx`, streamUrl: setup.streamUrl!, callId: id, timeLimitSecs: LIMITS.maxMinutes * 60, record: recorded });
      pickedUp = true;
    } catch (err) {
      // Their hangup may have come before the call row existed, so nothing else would end it or
      // release its hold. Most often that is the caller hanging up while this set up, which Telnyx
      // refuses the answer for as no longer active (callEnded): 11 of 528 incoming calls in the 30
      // days to Dec 16, each within 2s of ringing. That is a missed call, as one hung up while it
      // still rings is (routes/webhooks.ts), not a failure of ours with the refusal for its error.
      if (callEnded(err)) {
        console.log('incoming caller hung up before we picked up', id);
        await db.finish(id, { status: 'no_answer', pricePerMinuteCents: price });
      } else {
        console.error('answering an incoming call failed', id, errorText(err));
        await db.finish(id, { status: 'failed', error: `could not answer: ${String(err)}`, pricePerMinuteCents: price });
      }
    }
  } finally {
    // A call we don't pick up, refused or failed on the way, ends its voice session now: the socket
    // dialed for it, or the session opened while it rang.
    if (!pickedUp) {
      await preconnect;
      await session.fetch('https://session/ended', { method: 'POST' });
    }
  }
}
