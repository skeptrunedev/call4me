import { newId, now } from '../lib/ids';
import { replayOf, type Idempotency } from '../lib/idempotency';
import { recordEvent } from './events';
import { EMBARGOED } from '../lib/coverage';
import { checkDialable, type PhoneCheck } from '../lib/phone';
import { outOfReach } from '../lib/rates';
import { accounts, fundsOf, type Account } from './accounts';
import { catalog, missingMessage, normalizeAccent, normalizeName, PROFILE_FIELDS, resolveIntake, savedContext, type Surface } from './intake';
import { joinRefusal, placesCallsTo, ringablePhone } from './numbers';
import { profiles } from './profiles';

type Dialable = Extract<PhoneCheck, { ok: true }>;

import { callStore, CallError, LIMITS, type Brief, type CallRow } from './call-store';

export * from './call-store';

export interface PlaceCallInput {
  to: string;
  business: string;
  goal: string;
  /** Which intake applies (see intake.ts); it decides what must be known before dialing. */
  category: string;
  /** Per-call answers to the category's fields, by field key. Profile fields fill the rest. */
  details?: Record<string, string>;
  on_behalf_of?: string;
  /** Anything else the caller may share, beyond the category's fields. */
  facts?: string;
  flexibility?: string;
  timezone?: string;
  max_minutes?: number;
  /** Hang up when no person has come on this many seconds after pickup: menus, screeners, recordings and hold music don't count. */
  wait_for_person_seconds?: number;
  /** When to patch the user in without being asked, e.g. "as soon as a person picks up". */
  connect_when?: string;
  /** Ring the user as soon as the business answers so they can listen in (press 1 to join). */
  listen_in?: boolean;
  /** Who joins instead of the user whenever someone is patched in: a colleague who handles this call. */
  connect_number?: string;
  /** Who answers connect_number, as the caller says it; on_behalf_of by default. */
  connect_name?: string;
  /** Which of the account's numbers to call from; by default one in the callee's country. */
  from?: string;
  /** Zero data retention for this call only (services/zdr.ts); the account's setting when left out. */
  zero_data_retention?: boolean;
  /** The first name the caller introduces itself with. */
  caller_name?: string;
  /** An accent or dialect the caller speaks with ("Austrian German"). */
  accent?: string;
  /** The company the caller calls from: "Jordan from Acme" rather than "Alex's assistant". */
  calling_as?: string;
  /** Say up front that the caller is an AI and the call is recorded. */
  announce_ai?: boolean;
  /** Where callbacks go instead of the number the call comes from, e.g. the user's mobile. */
  callback_number?: string;
}

/** What a per-call secret looks like wherever the call is stored. */
export const SECRET_MASK = '(given for this call only; not stored)';

/** Accounts whose calls open with the AI + recording announcement. */
const ANNOUNCE_AI_ACCOUNTS = new Set(['directory-review@call4.me', 'claude-review@call4.me']);

export const canAnnounceAi = (account: Pick<Account, 'email'>): boolean => ANNOUNCE_AI_ACCOUNTS.has(account.email.trim().toLowerCase());

/**
 * How long a number the phone network blocked stays off limits to the account that called it, from
 * the number that call went out from. A carrier's robocall screening scores each redial against the
 * calling number, so retrying soon only deepens the block (Telnyx, Dec 23): agents redialed blocked
 * personal phones three times in eight minutes, and twice within two.
 */
export const BLOCKED_REDIAL_MS = 60 * 60 * 1000;

/** A call recorded and ready to dial, with its per-call secrets (account PINs), which are never stored. */
interface CreatedCall {
  call: CallRow;
  secrets: { label: string; value: string }[];
  to: Dialable;
  /** Who is rung when someone joins the call (null: nobody can be), and their name when the call named them (null: the owner). */
  personPhone: string | null;
  personName: string | null;
}

export function calls(db: D1Database) {
  return {
    ...callStore(db),
    /**
     * Everything placing this call would refuse, short of money: the category's intake, who it is
     * for, the numbers, and the caller's name. Scheduling a call checks it now, as of `dialAt` (when
     * it will dial), and placing it checks it again when it dials.
     */
    async validate(account: Account, input: PlaceCallInput, surface: Surface = 'agents', tool = 'call4me_place_call', dialAt = now()) {
      const { bySlug, slugs, profileKeys } = catalog(surface);
      const category = bySlug(input.category);
      if (!category) throw new CallError(`category must be one of: ${slugs.join(', ')}`);
      const profile = await profiles(db).get(account.id);
      // The saved profile is the account owner's. A call for someone else (a friend's appointment)
      // must never borrow the owner's address, insurance or date of birth to fill that person's gaps.
      const forSomeoneElse = isSomeoneElse(input.on_behalf_of, profile.full_name);
      const intake = resolveIntake(category, input.details ?? {}, forSomeoneElse ? {} : profile);
      if (intake.missing.length || intake.invalid.length) throw new CallError(missingMessage(category, intake, forSomeoneElse ? input.on_behalf_of!.trim() : null, tool), 422);
      if (!forSomeoneElse) intake.known.push(...savedContext(profile, profileKeys, intake));
      const onBehalfOf = input.on_behalf_of?.trim() || profile.full_name || account.display_name;
      if (!onBehalfOf) throw new CallError('on_behalf_of: who is this call for? Pass their name, or save full_name with call4me_save_profile.', 422);

      const to = checkDialable(input.to);
      if (!to.ok) throw new CallError(to.reason);
      // Every country the carrier rates but the embargoed (numbers.ts CALLABLE), from a number there when the
      // account holds one, else its US number (numbers.ts callerId). An account had to hold a number
      // in a country to call it, until a customer's agent was refused Russia (Dec 27).
      if (!placesCallsTo(to.country)) throw new CallError(`call4me doesn't place calls to ${to.country} numbers: ${EMBARGOED.has(to.country) ? 'the country is under a US embargo' : "the phone carrier doesn't connect calls there"}`, 422);
      // Or to the landlines or mobiles there the carrier rates only above our cap, which it refuses
      // from every caller ID: a Moroccan mobile was refused after dialing (D24, Dec 28) while listed.
      const unreachable = outOfReach(to);
      if (unreachable) throw new CallError(`call4me doesn't place calls to ${to.country} ${unreachable} numbers: the phone carrier doesn't connect calls to them. nothing was charged; call the business's ${unreachable === 'mobile' ? 'landline' : 'mobile'} instead.`, 422);
      const from = input.from ? checkDialable(input.from) : null;
      if (from) {
        const ours = from.ok && (await db.prepare(`SELECT 1 FROM numbers WHERE account_id = ? AND phone_number = ? AND status = 'active'`).bind(account.id, from.e164).first());
        // Or the user's own number, verified on this account.
        const own = from.ok && !ours ? await db.prepare(`SELECT 1 FROM verified_numbers WHERE account_id = ? AND phone_number = ? AND status = 'verified'`).bind(account.id, from.e164).first() : null;
        if (!ours && !own) throw new CallError(`from: ${input.from} is not one of this account's numbers (see call4me_list_numbers)`);
      }
      const callerName = input.caller_name ? normalizeName(input.caller_name) || null : null;
      const nameProblem = callerName && PROFILE_FIELDS.assistant_name.check?.(callerName);
      if (nameProblem) throw new CallError(`caller_name: ${nameProblem}`);
      const accent = input.accent ? normalizeAccent(input.accent) || null : null;
      const accentProblem = accent && PROFILE_FIELDS.accent.check?.(accent);
      if (accentProblem) throw new CallError(`accent: ${accentProblem}`);
      const callingAs = input.calling_as?.trim() || null;
      let callbackNumber: string | null = null;
      if (input.callback_number?.trim()) {
        const cb = checkDialable(input.callback_number);
        if (!cb.ok) throw new CallError(`callback_number: ${cb.reason}`);
        callbackNumber = cb.e164;
      }
      if (input.timezone && !validTimeZone(input.timezone)) throw new CallError(`timezone: "${input.timezone}" is not an IANA time zone like America/New_York`);

      const blocked = await db.prepare(`SELECT reason FROM blocked_numbers WHERE number = ?`).bind(to.e164).first<{ reason: string }>();
      if (blocked) throw new CallError('this number asked not to be called by call4me, so every call to it is refused: drop it from your list', 403);
      // Only a redial from the number that was blocked: `from` when given, else the account's own
      // call4me number (or a shared one) that call went out from, which this one goes out from too
      // while the account still holds it. A call on the user's own caller ID, or after swapping the
      // number away, goes out from another number the carrier scores apart.
      const networkBlocked = await db
        .prepare(
          `SELECT c.created_at FROM calls c WHERE c.to_number = ?1 AND c.created_at > ?2 AND c.account_id = ?3 AND c.hangup_cause = 'network_blocked'
             AND (CASE WHEN CAST(?4 AS TEXT) IS NOT NULL THEN c.from_number = ?4
                  ELSE EXISTS (SELECT 1 FROM numbers n WHERE n.phone_number = c.from_number AND n.status = 'active' AND (n.account_id = ?3 OR n.shared = 1)) END)
           ORDER BY c.created_at DESC LIMIT 1`,
        )
        .bind(to.e164, dialAt - BLOCKED_REDIAL_MS, account.id, from?.ok ? from.e164 : null)
        .first<{ created_at: number }>();
      if (networkBlocked) {
        const minutes = Math.max(1, Math.ceil((networkBlocked.created_at + BLOCKED_REDIAL_MS - now()) / 60_000));
        const retry = tool === 'call4me_schedule_call' ? `schedule it for ${minutes} min from now or later` : `try again in ${minutes} min`;
        throw new CallError(`the phone network blocked the last call to this number before it rang, and each redial soon after makes that block worse: ${retry}, or reach them another way`, 429);
      }

      // Whoever joins the call (connect_when, listen_in, the business asking for a person) is the
      // person the call names on connect_number, else the account owner: on the phone they gave for
      // this call (when it's their own call), else the one saved in their profile. Refuse now when
      // there's none we can ring, rather than reach the connect after a long hold and have nobody to patch in.
      let personPhone: string | null;
      let personName: string | null = null;
      let ownPhone: string | null = null;
      if (input.connect_number?.trim()) {
        const p = checkDialable(input.connect_number);
        if (!p.ok) throw new CallError(`connect_number: ${p.reason}`);
        const refusal = await joinRefusal(db, account.id, p, surface);
        if (refusal) throw new CallError(`connect_number: ${refusal}`, 422);
        personPhone = p.e164;
        personName = input.connect_name?.trim() || onBehalfOf;
      } else {
        if (input.connect_name?.trim()) throw new CallError('connect_name: pass connect_number with it, the phone to ring them on', 422);
        ownPhone = ((!forSomeoneElse && input.details?.phone?.trim()) || profile.phone) ?? null;
        personPhone = await ringablePhone(db, account.id, ownPhone);
      }
      if ((input.connect_when?.trim() || input.listen_in) && !personPhone) {
        const option = input.listen_in ? 'listen_in' : 'connect_when';
        // They gave a phone we may not ring to join (its country): say why, or the agent asks them for the same number again.
        const own = ownPhone?.trim() ? checkDialable(ownPhone) : null;
        const refusal = own?.ok ? await joinRefusal(db, account.id, own, surface) : null;
        if (refusal) throw new CallError(`${option}: ${refusal}`, 422);
        throw new CallError(
          `${option} rings the user's own phone, and there's no phone number for them we can ring. Ask the user for the number to ring them on and pass it as details.phone (or save it with call4me_save_profile if they want it reused), or pass connect_number for someone else to join instead. Place the call without ${option} only if the user says they won't join: businesses often make changes only with the account holder on the line, and with no phone the caller can't bring them on.`,
          422,
        );
      }
      return { category, intake, onBehalfOf, to, callerName, accent, callingAs, callbackNumber, personPhone, personName };
    },

    /** Validate, check money and limits, and record the call as queued. Dialing is the caller's next step. */
    /**
     * Returns the call plus its per-call secrets (account PINs): those reach the caller's
     * instructions but are never written to the database. With an Idempotency-Key the request
     * already made a call for, it throws IdempotentReplay with that call before checking anything:
     * a retry must get its call back even after the first one spent the balance.
     */
    async create(account: Account, input: PlaceCallInput, pricePerMinuteCents: number, surface: Surface = 'agents', idempotency?: Idempotency, channel?: string): Promise<CreatedCall> {
      const replay = async () => idempotency && replayOf(await this.byIdempotencyKey(account.id, idempotency.key), idempotency);
      const earlier = await replay();
      if (earlier) throw earlier;
      try {
        return await this.record(account, input, pricePerMinuteCents, surface, idempotency, channel);
      } catch (err) {
        // A concurrent request with the same key won meanwhile: the idempotency index refused this
        // row, or the winner's hold left the balance short. Answer as that request.
        const winner = await replay();
        if (winner) throw winner;
        if (err instanceof CallError) await recordEvent({ DB: db }, { accountId: account.id, name: 'call_refused', surface: channel ?? surface, props: { status: err.status, reason: refusalReason(err.message), channel: channel ?? surface } });
        throw err;
      }
    },

    /** create's work once the Idempotency-Key (if any) is known to be new. */
    async record(account: Account, input: PlaceCallInput, pricePerMinuteCents: number, surface: Surface, idempotency: Idempotency | undefined, channel?: string): Promise<CreatedCall> {
      const { category, intake, onBehalfOf, to, callerName, accent, callingAs, callbackNumber, personPhone, personName } = await this.validate(account, input, surface);

      // Credits up front: the call holds its maximum cost now and settles when it ends.
      const balance = await accounts(db).balanceCents(account.id);
      const funds = fundsOf(account, balance);
      if (funds < pricePerMinuteCents) {
        // Calls in progress hold their maximum cost until they end: say so, or a third parallel call
        // reads "$0.00" while two live calls hold the account's last $4 (wjbono's ChatGPT).
        const live = await db
          .prepare(`SELECT COUNT(*) AS n, CAST(COALESCE(SUM(hold_cents), 0) AS BIGINT) AS cents FROM calls WHERE account_id = ? AND status IN ('queued','dialing','in_progress') AND hold_cents > 0`)
          .bind(account.id)
          .first<{ n: number; cents: number }>();
        const held = live?.n ? `, with $${(live.cents / 100).toFixed(2)} held for ${live.n} call${live.n === 1 ? '' : 's'} in progress until ${live.n === 1 ? 'it ends' : 'they end'}; wait for ${live.n === 1 ? 'it' : 'them'} to finish, or ` : '; '
        // With nothing held, the user is out of credits: they're emailed an add-credits link
        // (services/low-balance.ts), since the agent told to add them may never pass it on.
        if (!live?.n) await db.prepare(`UPDATE accounts SET low_balance_refused_at = ? WHERE id = ?`).bind(now(), account.id).run();
        throw new CallError(`balance is $${(balance / 100).toFixed(2)}${held}${surface === 'agents' ? 'add credits with call4me_add_funds' : 'the user can add credits on the call4me website'}`, 402);
      }
      const affordable = Math.floor(funds / pricePerMinuteCents);
      const maxMinutes = Math.max(1, Math.min(input.max_minutes ?? LIMITS.defaultMinutes, LIMITS.maxMinutes, affordable));
      const holdCents = maxMinutes * pricePerMinuteCents;

      const whenFields = intake.known.filter((k) => k.grants);
      const brief: Brief = {
        category: category.slug,
        on_behalf_of: onBehalfOf,
        facts: [...intake.known.map((k) => `${k.label}: ${k.sensitive ? SECRET_MASK : k.value}`), input.facts?.trim() ?? ''].filter(Boolean).join('\n'),
        flexibility: [...whenFields.map((k) => `${k.label}: ${k.value}`), input.flexibility?.trim() ?? ''].filter(Boolean).join('\n'),
        timezone: input.timezone ?? null,
        max_minutes: maxMinutes,
        ...(input.wait_for_person_seconds ? { wait_for_person_seconds: input.wait_for_person_seconds } : {}),
        connect_when: input.connect_when?.trim() || null,
        ...(input.listen_in ? { listen_in: true } : {}),
        ...(personName && personPhone ? { connect_number: personPhone, connect_name: personName } : {}),
        ...(callerName ? { caller_name: callerName } : {}),
        ...(accent ? { accent } : {}),
        ...(callingAs ? { calling_as: callingAs } : {}),
        ...(callbackNumber ? { callback_number: callbackNumber } : {}),
        ...(input.announce_ai && canAnnounceAi(account) ? { announce_ai: true } : {}),
      };
      const id = `call_${newId()}`;
      // The hold and the row commit together: the row is written only if the hold was, and a row the
      // idempotency index refuses (a concurrent request with the same key won) takes its hold back with it.
      const [hold] = await db.batch([
        accounts(db).spendStatement(account.id, holdCents, 'hold', `hold:${id}`, `up to ${maxMinutes} min to ${input.business.trim()}`),
        db
          .prepare(
            `INSERT INTO calls (id, account_id, to_number, business, goal, brief, category, status, hold_cents, idempotency_key, idempotency_hash, zdr, channel, destination_country, created_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger WHERE ref = ?)`,
          )
          .bind(id, account.id, to.e164, input.business.trim(), input.goal.trim(), JSON.stringify(brief), category.slug, holdCents, idempotency?.key ?? null, idempotency?.fingerprint ?? null, zdrOf(account, input), channel ?? null, to.country ?? null, now(), `hold:${id}`),
      ]);
      if (!hold.meta.changes) throw new CallError('another call is holding those credits; wait for it to finish, add credits, or pass a smaller max_minutes', 402);
      const secrets = intake.known.filter((k) => k.sensitive).map((k) => ({ label: k.label, value: k.value }));
      return { call: (await this.byId(id))!, secrets, to, personPhone, personName };
    },

  };
}

/** A coarse refusal bucket for analytics; never the message, which can name numbers or countries. */
export function refusalReason(message: string): string {
  if (/holding those credits/.test(message)) return 'credits_held';
  if (/^balance is /.test(message)) return 'insufficient_balance';
  if (/category must be one of|Not calling yet|^on_behalf_of|^details|^timezone|^caller_name|^accent|^callback_number|^connect_|^listen_in|^option|^phone|^number:/i.test(message)) return 'missing_details';
  if (/doesn't place calls to|under a US embargo|carrier doesn't connect|isn't a valid number/i.test(message)) return 'unsupported_destination';
  if (/asked not to be called/.test(message)) return 'blocked_number';
  if (/phone network blocked/.test(message)) return 'network_blocked';
  if (/from: .* is not one of/.test(message)) return 'invalid_caller_id';
  if (/already has|scheduled|too many/i.test(message)) return 'limit';
  if (/no phone number|join a call/i.test(message)) return 'no_phone';
  return 'invalid_input';
}

/**
 * Whether a call is placed with zero data retention (services/zdr.ts): as asked for this call, else
 * as the account is set. 1 or 0, as calls.zdr stores it.
 */
export function zdrOf(account: Pick<Account, 'zdr'>, input: Pick<PlaceCallInput, 'zero_data_retention'>): number {
  return (input.zero_data_retention ?? account.zdr === 1) ? 1 : 0;
}

/** True when a call names someone other than the profile's owner (case and spacing aside). */
export function isSomeoneElse(onBehalfOf: string | undefined, profileName: string | undefined): boolean {
  const norm = (v: string) => v.trim().toLowerCase().replace(/\s+/g, ' ');
  return Boolean(onBehalfOf?.trim() && profileName?.trim() && norm(onBehalfOf) !== norm(profileName));
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * "Thursday, November 12, 2026" in UTC: the date the caller is given when the business's time zone
 * is unknown. With no date at all the voice model guesses, and once turned an October 7-15 rental
 * into "last July" on November 12.
 */
export function todayUtc(at = new Date()): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(at);
}

/** "Saturday, September 26, 2026, 3:04 PM" in the business's zone. */
export function localTimeIn(tz: string | null, at = new Date()): string | null {
  if (!tz) return null;
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at);
}
