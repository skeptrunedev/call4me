import { closeDatabase, withPostgres } from '../lib/db';
import { DurableObject } from 'cloudflare:workers';
import { ACTIVE, callStore, ceilingAt, LIMITS, lowCreditDeadline, openTaskOf, OUT_OF_CREDITS, redact, STREAM_STOPPED, type CallRow, type TranscriptLine } from '../services/call-store';
import { callEnded, streamSlotTaken, telnyx } from '../lib/telnyx';
import { beepFrames, dtmfFrames, FRAME_MS, pcmuAudible, pcmuMs } from './dtmf';
import { FillerGate, hearing, narratesHangUp, type GateOut, type Line } from './filler-gate';
import { InputPace } from './input-pace';
import { kind, Tally } from './tally';
import { Playout } from './playout';
import { asksForMessage, asksUsToWait, connectCheckMessage, KEY_TRANSCRIPT_LAG_MS, forcedHandoffMessage, greetingWaiting, greetingWaitingUnflagged, holdingLineMessage, isPhoneMenu, MenuRecovery, menuStartedOver, messageAfterGreeting, messageStalled, messageUnanswered, missedHandoff, signedOff, voicemailLeft, type KeyPress, saidIntoHold, updateOnHoldMessage } from './handoff';
import { alreadyUnreachable, callerHoldsFor, joinDelay, joinedMessage, lastTokens, leftMessage, legEnded, listeningMessage, mergeTranscript, resumeInput, ringingMessage, unreachableMessage, unreachableNote, type LiveInput, type PersonMode } from './person';
import { HoldMeter, personHeard, type HoldChange } from './hold';
import { correction, NumberGuard, numbersToRead, readBackCorrection, type Misread } from './number-guard';
import { joinNotPossible, notThem, PersonGuard, type PersonSaid } from './person-guard';
import { heardTwice, RepeatGuard } from './repeat-guard';
import { midConversation } from './time-limit';
import { readVoicemailRules, voicemailRuleText } from './voicemail-rule';
import { BACK_OFFICE_TOOLS, backOfficeTaskLine, OPEN_TASK_TOOL, steerBackOfficeLine, steerLine, taskBlock, taskBroughtUp, voicemailMessage } from './prompt';
import { EDGE_COLO_HEADER } from './stub';
import { answeredAfterScreener, INITIAL_MACHINE_STATE, machineGuidance, machineTransition, screenerAskedRecently, SCREENING_NOTE, voicemailGreeting, type VoicemailRule, type MachineEvent, type MachineGuidance, type MachineState } from './voicemail';

/**
 * One live phone call: Telnyx's media stream on one side, a GPT-Live session on the other.
 * Both speak G.711 u-law at 8 kHz, so audio is relayed as-is in both directions.
 *
 * Lifecycle:
 *   /preconnect answering a call, GPT-Live's socket is dialed while the worker reads its setup
 *   /setup      the worker stores the call's instructions before dialing or answering
 *   /stream     Telnyx connects its media WebSocket (audio flows once the call is answered)
 *   /answered   the call.answered webhook; GPT-Live starts here, not at dial time, so it
 *               never hears ringback
 *   /ended      the call.hangup webhook, or an incoming call we didn't pick up; close everything
 *
 * GPT-Live's back office (a Responses model with end_call / ask_user / press_digits)
 * runs our functions; we answer them over the same socket.
 *   /answer     call4me_answer_question; the answer goes straight to the voice model
 *   /steer      call4me_steer_call; something new from the user, any time, joins the instructions
 *   /hang-up    call4me_hang_up; the hangup webhook finishes and bills the call as usual
 *
 * The person's own phone (person.ts): /connect-person rings it, /person-answered puts them on the
 * call (or leaves them listening in), /person-key puts a listener on the call on 1 and relays their
 * keys to the business once they're on, /person-left takes them off it.
 */

const OPENAI_LIVE_URL = 'https://api.openai.com/v1/live/sessions';
/**
 * How many updates the user may send one call (steer). Each joins the call's instructions for good,
 * and a session that takes the call over starts with them, within GPT-Live's 16,384-token limit on
 * startup instructions: twenty of the longest (1,000 characters each) come to about 6,500 tokens,
 * and the longest brief's instructions to about 5,800.
 */
const MAX_STEERS = 20;
/** How long ask_user holds the back office for an answer. One that comes later still reaches the caller. */
const QUESTION_WAIT_MS = 120_000;

/** What the voice model is told once a question to the person has gone unanswered. */
const noAnswer = (question: string) =>
  `No answer is available from the person you work for about "${question.slice(0, 300)}". Stop waiting for it and do not keep saying you are checking or waiting to hear back. When the other person is waiting for your answer, say you don't have that detail and ask whether they can proceed or look it up using facts already supplied. Carry on with anything else you can accomplish. Never guess facts or accept anything outside your permission. If nothing can proceed, ask what is needed for a follow up, then say goodbye and delegate end_call. Do not promise a callback has been arranged. Stay silent during a phone menu, hold, transfer, or while the other person is speaking. A later answer will still be delivered.`;
/** The other side usually speaks first ("Hi, thanks for calling..."). If nobody has, and they've been quiet this long, nudge. */
const SILENT_PICKUP_MS = 5_000;
/** From this long after pickup, sound nobody has transcribed holds that nudge only until a pause this long (nudgeWhenSilent). */
const LATE_HELLO_MS = 8_000;
const LATE_HELLO_QUIET_MS = 1_500;
/** Longest an incoming call waits to be answered while its voice session opens (prewarmLive). */
const PREWARM_WAIT_MS = 2_500;
const TRANSCRIPT_FLUSH_MS = 2_000;
/** Pickup-to-session-start budget, and how long a call may stay silent both ways before it is abandoned. */
const SESSION_START_LIMIT_MS = 10_000;
/**
 * How long a voice session's socket gets, once open, to start its session before it is dialed
 * again, and how many sockets a session start gets in all. GPT-Live starts one 0.25-1.9s after its
 * socket opens. On Nov 30 from 7:50 AM PT about a quarter of its sockets never started one: most
 * closed 2.8s in with no word (1006), one stayed open and silent, and a fresh socket started
 * normally (call_fkda93fsei0wh2tc). Ending the call on the first one hung up on SimonMed 3s after it
 * answered (call_l0urhcn0x5l6q41n), and the call's start limit still bounds the retries.
 */
const LIVE_START_ATTEMPT_MS = 3_500;
const LIVE_START_ATTEMPTS = 3;
/**
 * GPT-Live saying it is too busy to start a session: another socket a moment later may well get one
 * (unstartedEnded). While OpenAI was overloaded on Dec 19, call_a8hzanj8ruxf5iet got "The server is
 * overloaded or not ready yet" 2.8s after pickup and failed, and the same user's next call went through.
 */
const LIVE_OVERLOADED = /\boverloaded\b|\bnot ready yet\b/i;
const SILENCE_LIMIT_MS = 30_000;
/** How long after pickup a line that has never made a sound (no words, no audio) is given up on. */
const DEAD_AIR_MS = 60_000;
/**
 * How long after we pick up an incoming call its caller may go without a word, sound or no sound.
 * Music on an outbound call is the business's queue, worth waiting through; nobody calls in to put
 * us on hold without saying so first, and that "please hold" is words.
 */
const WORDLESS_CALLER_MS = 90_000;
/**
 * How long a hold a person asked for (HoldMeter.byPerson) may stay silent and still be waited on
 * past the time limit. Someone who goes to look, or presses a hold button with no music, is back
 * within minutes; a line silent for longer is dead. Shorter than a hold extension, so a line silent through a whole one never gets another.
 * The same goes for a line that has only rung or played since a key put us through or since
 * pickup, with nobody saying a word (deadHold).
 */
const SILENT_HOLD_MS = 10 * 60_000;
/**
 * How long a hold that is a transfer or a queue (HoldMeter.byPerson false: transferred, queued, or
 * ringing after a key or since pickup) may stay silent and still be waited on past the time limit.
 * Nobody we spoke with is coming back to it, and a live transfer or queue makes sound: rings, music,
 * announcements. Amazon's loop goes quiet 11.4s between plays. A person who went to look keeps
 * SILENT_HOLD_MS. Saurabh's Frontier call was put on hold after the menu's keys, went silent 7s
 * later, and was held 15 more minutes at its 5-minute limit, 178s into the silence
 * (call_8heaxw0oawgbbp48, Dec 14).
 */
const SILENT_LINE_HOLD_MS = 2 * 60_000;
/**
 * How long the line may carry no sound and no words from their side, off hold, once a menu key has
 * gone in, before the call is ended as a dead transfer (deadTransfer). A key's transfer answers
 * within seconds with a prompt, ringback or music; a person who picks up says something, and one
 * who needs time asks us to wait, which starts a hold (a silent hold is deadHold's, and never hung
 * up on). With none of that the transfer went dead without hanging up, and the line only ever ended
 * at the time limit, billed at the full rate: twice on Dec 14 a menu key led to a minute of talk and
 * then no sound from their side for 7.5 and 12.8 minutes (call_ccjykdocy38qogpg,
 * call_oqeihogaegkllbyr). Half of SILENT_HOLD_MS, since nobody asked us to wait, and still minutes
 * past the seconds a live transfer takes to make a sound.
 */
const DEAD_TRANSFER_MS = 5 * 60_000;
/** Whom a hold waits on, for the log: on a call with zero data retention it is all that tells a silent hold's two allowances apart. */
const holdKind = (person: boolean) => (person ? 'a person asked us to wait' : 'a transfer or queue');
/** What the recap reads about a dead transfer (routes/webhooks.ts writeRecap), so the user knows to call again. */
const DEAD_TRANSFER_NOTE = `the line went silent after the phone menu transfer and stayed silent ${DEAD_TRANSFER_MS / 60_000} minutes, so call4me hung up; calling again may get through`;
/**
 * Audio from the phone normally starts within half a second of pickup. Telnyx sometimes drops the
 * stream within ~100ms of connecting and never says so (no streaming.started, no close reaching us),
 * leaving a socket that carries nothing; after this long without a frame it is reattached.
 */
const FIRST_AUDIO_LIMIT_MS = 4_000;
/**
 * A phone stream can also die mid-call without closing: Telnyx's end of the socket drops, it
 * reconnects or gives up (streaming.failed), and no close ever reaches ours. Gaido's Seafood's
 * caller heard none of the host's minute of talk after one and sat silent until the time limit. A
 * far end that stops sending audio stops the frames too, so once they stop the session asks Telnyx:
 * a mark comes back once the audio queued ahead of it has played (61ms on an idle line), and only a
 * stream that is gone stays quiet.
 */
const PHONE_QUIET_MS = 2_000;
const MARK_REPLY_MS = 3_000;
/** After end_call, let the goodbye finish playing before hanging up. */
const HANGUP_GRACE_MS = 700;
/**
 * An update from the user this recent is one the caller may not have said yet: the next end_call
 * waits for it once (updateUnsaid). Jainil's card number correction came in 6s before the back
 * office's end_call, while the caller was mid-goodbye, and the hang-up went ahead with it unsaid
 * (call_goxumv6bf88oxd9z, Dec 25).
 */
const UPDATE_UNSAID_MS = 30_000;
/** How often a person who picked up a ring to join is checked on while the caller says who's joining (joinDelay). */
const JOIN_CHECK_MS = 250;
/** Quiet time after the last words before checking for a hand-off the voice model skipped. */
const HANDOFF_QUIET_MS = 1_500;
/**
 * How long the back office gets to ring the person after the caller says it's bringing them on,
 * before the session rings them itself (keepJoinPromise). Its own ring starts about a second after
 * the hand-off, which comes with the caller's words (1.0s and 1.2s on call_ou92de3t2mlh0i9w and
 * call_sugcnxs4kyat2dcg, Dec 17, 2026).
 */
const JOIN_PROMISE_MS = 6_000;
/** Silence after a callback request before it counts as left on voicemail (see messageUnanswered). */
const UNANSWERED_MS = 45_000;
/** Silence after a message on a line the carrier flagged as automated before it counts as left on voicemail. */
const VOICEMAIL_QUIET_MS = 6_000;
/** How long after telling the caller to say a stalled voicemail message (restartStalledMessage) the line is checked again. */
const STALLED_RECHECK_MS = 15_000;
/** What the caller is told when its voicemail message stopped short (restartStalledMessage). */
const stalledMessage = (rule: VoicemailRule) =>
  `The voicemail is recording, and it has heard only the start of your message, or none of it. ${rule.mayLeave ? '' : 'If your task says not to leave a message, hand off to hang up (end_call) now without one. Otherwise: '}Say your whole message now: ${voicemailMessage(rule.noNumber)}. Then hand off to hang up (end_call).`;
/**
 * How long past a user's wait for a person (checkPersonWait) the hang-up may wait on words just in
 * that could be a person picking up, or on our caller mid-sentence (a voicemail message).
 */
const PERSON_WAIT_GRACE_MS = 30_000;
const PERSON_WAIT_RECHECK_MS = 2_000;
/** Their words this recent may be a person who just picked up (checkPersonWait). */
const PERSON_TALKING_MS = 4_000;
/** How long after our caller stops talking someone may still be about to answer it (checkPersonWait). */
const PERSON_REPLY_MS = 10_000;
/** Quiet after a greeting's "leave a message" before its recording counts as started, beep or not (greetingWaiting). */
const GREETING_QUIET_MS = 4_000;
/**
 * The same quiet on a line the carrier took for a person: one who asks us to leave a message and
 * hears nothing speaks up again ("hello?") well within it.
 */
const PERSON_GREETING_QUIET_MS = 10_000;
/** Who the filler gate kept the caller's words from, for the call's log. */
const HEARD_BY: Record<Line, string> = { automated: 'an automated line', talking: 'a line still talking', waiting: 'a person waiting on the caller' };
/**
 * A menu gets its keypad choice once the recording has paused: its audio quiet this long, and its
 * transcript (which trails the audio by about a second) settled too. Menus take keys while they
 * are still talking but give only 2-3s after the last option before replaying or hanging up (CDW
 * replays after 2s, then disconnects), so a choice made seconds after the menu ends never lands.
 */
const MENU_AUDIO_QUIET_MS = 700;
const MENU_TRANSCRIPT_QUIET_MS = 600;
/** Music under a menu never goes quiet: a settled transcript alone is enough after this long. */
const MENU_TRANSCRIPT_ONLY_MS = 3_000;
/** A back-office run that never reports back stops blocking new ones after this long. */
const BACK_OFFICE_STALE_MS = QUESTION_WAIT_MS + 15_000;
const MAX_FORCED_HANDOFFS = 12;
/** Menu checks run at every pause in a recording, so they get their own, larger budget. */
const MAX_MENU_CHECKS = 40;
/**
 * After a key the caller stays off the line until the menu answers it, at most this long. Liberty
 * Mutual's speech-and-keypad menu takes a second or two to act on a key, and the voice model's
 * "Hmm." after the tool result replaced the key as the menu's answer (call_11ctp62kjbc9rb3k).
 */
const KEY_REPLY_HOLD_MS = 8_000;
/** 20ms of PCMU, the format the stream asks for (lib/telnyx.ts STREAM): 160 bytes, one a sample. */
const PCMU_FRAME_BYTES = 160;
/**
 * Frames in a row from pickup under half a PCMU frame that show the call's audio is in another
 * format (measureFormat): half a second. G.729, at 20 bytes a frame, is the one seen.
 */
const FOREIGN_FRAMES = 25;
/** How many bytes a base64 payload holds. */
const base64Bytes = (payload: string) => Math.floor((payload.length * 3) / 4) - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
/** Words transcribed this soon after a key are the tail of the prompt before it, not the menu's answer. */
/** One brief acknowledgment while an attended question is pending. */
const HOLDING_LINE_QUIET_MS = 8_000;
const MAX_HOLDING_LINES = 1;
/**
 * The alarm doubles as a heartbeat that outlives this instance: Cloudflare can reset a session
 * mid-call, and a fresh instance with no phone stream first asks Telnyx to reattach it, then
 * hangs up rather than bill a call nobody is listening to.
 */
const HEARTBEAT_MS = 20_000;
const REATTACH_WAIT_MS = 15_000;
/**
 * Telnyx frees a call's one stream slot a moment after its stop answers, so a start right behind
 * the stop can still be refused as taken (startStream): asked again this much later, then twice
 * that, and so on, STREAM_START_ATTEMPTS times in all, well inside REATTACH_WAIT_MS.
 */
const STREAM_SLOT_RETRY_MS = 1_000;
const STREAM_START_ATTEMPTS = 4;
/**
 * How long a reattach waits for Telnyx's streaming.stopped after it took the stop, before asking for
 * the new stream regardless (recoverStream). On the three reattaches in Telnyx ticket 917939 it came
 * 146-161ms after the stop was sent.
 */
const STREAM_STOPPED_WAIT_MS = 2_000;
/**
 * How long after Telnyx's streaming.stopped the replacement is asked for: the event can come a few
 * milliseconds before the stop has finished inside Telnyx, and they asked us to wait at least this
 * long before a new streaming_start (ticket 917939, Dec 10).
 */
const STREAM_STOPPED_SETTLE_MS = 200;
/**
 * A stop on the phone stream this soon after a reattach's start went through is the stream's, not
 * the call's (onPhoneFrame), at most REATTACH_STOPS_FORGIVEN times a call. The old stream's stop can
 * land after the new stream is asked for: on call_yblpioqcv9jeqrf1 (Dec 31) Telnyx's
 * streaming.stopped reached us 2.4s after the stop, the start went through at once, and a stop came
 * 0.7s later, after the reattach had finished; ending the call on it hung up on the business. The
 * call beside it (call_fm5613lc1f9c254n), whose stop landed while its start was still being refused,
 * was reattached again and finished normally.
 */
const REATTACH_STOP_GRACE_MS = 5_000;
const REATTACH_STOPS_FORGIVEN = 2;
/**
 * GPT-Live closes every session this long after it starts, as "expired": its docs give the reason
 * but not the length. call_f7ihvt0ubr23hf6e (2026-11-15, American Airlines) held two hours on one
 * session, which expired 7199.4s after it started and hung up on the customer. session.started's
 * expires_at, when it comes (7200s out), wins over this.
 */
const SESSION_MAX_MS = 7_200_000;
/**
 * expires_at is trusted only this far from the session's start: one sent in milliseconds, or from
 * a skewed clock, would put every rollover in the wrong place, so SESSION_MAX_MS stands instead.
 */
const SESSION_LENGTH_RANGE_MS = [60_000, 24 * 60 * 60_000] as const;
/**
 * A session is replaced before it expires (maybeRollLive): in its last 20 minutes (of 120) at a
 * quiet moment on hold, and in its last 8 at any quiet moment, in both with nothing under way on
 * its socket. In its last minute, only a function running holds it back: expiring, it would drop
 * the rest just the same. Shares of its length, so staging's short VOICE_SESSION_SECONDS runs the
 * same path.
 */
const ROLL_ON_HOLD_SHARE = 20 / 120;
const ROLL_ANY_QUIET_SHARE = 8 / 120;
const ROLL_ANYWAY_SHARE = 1 / 120;
/** How long the line must have been quiet for it: on hold, the transcript; otherwise, both sides. */
const ROLL_HOLD_QUIET_MS = 8_000;
const ROLL_QUIET_MS = 2_000;
/** How often a rollover that is due looks for that quiet moment. */
const ROLL_CHECK_MS = 500;
/**
 * The phone audio a replacement session gets as it takes over: the line while it started, up to
 * 4s. GPT-Live rejects an input audio burst over 5s (LiveKit's GPT-Live plugin, which rolls its
 * sessions over the same way).
 */
const STANDBY_FRAMES = 4_000 / FRAME_MS;
/** A replacement not started this long after it was dialed is dropped, and a later heartbeat tries again. */
const STANDBY_START_LIMIT_MS = SESSION_START_LIMIT_MS;
/** How long a replaced session's socket is kept open for its session.closed. */
const RETIRE_MS = 5_000;
/**
 * Rollovers a call gets. A session that closes within ROLL_MIN_AGE_MS of starting ends the call
 * instead, a new one would only fail the same way, unless it is the call's first and its connection
 * just dropped (liveEnded).
 */
const MAX_ROLLOVERS = 4;
const ROLL_MIN_AGE_MS = 60_000;
/** Between the wrap-up heads-up and the hard stop. */
const WRAP_UP_MS = 40_000;
/**
 * Before a hard stop the credits can't extend, the caller is told to say goodbye now (sayGoodbye):
 * the talk extension that used the last of them was its only notice, and at Vázquez Lameiras it
 * asked mornings or afternoons, said it would check with Alexey, and was cut off 60s after the
 * extension with no goodbye (Dec 21).
 */
const GOODBYE_MS = 15_000;
/** How long a call screener may stay quiet after its prompt before the caller introduces itself anyway. */
const SCREENER_QUIET_MS = 6_000;
/**
 * How long a call screener none of whose words reached the transcript gets before the caller
 * introduces itself: AccuVision Optometry's prompt was never transcribed, and our caller sat
 * silent 75s until it spoke up on its own.
 */
const UNHEARD_SCREENER_MS = 15_000;
/**
 * Before that, how long the line must be quiet after a prompt the carrier says has ended but none of
 * whose words we heard. A person who picked up and waits for the caller is taken for a screener too:
 * a friend's phone, its background sound but no words, waited on call_6925nhe8ysqrqcpw until she hung
 * up 18s in. A prompt still playing is audible, so it is still waited out.
 */
const UNHEARD_SCREENER_QUIET_MS = 2_000;

/**
 * Quiet after a voicemail greeting before a screening verdict is taken for its beep. The verdict also
 * fires at a pause inside the greeting ("...is not available" / "At the tone, please record"): in the
 * last week of 2026 the greeting went on after 25 of 57, nearly always within 2.5s, and Blake's New
 * Year message to Chris was spoken over the rest of it. A mailbox gives up after about 5s of quiet.
 */
const ASSUMED_BEEP_QUIET_MS = 2_000;
/** Quiet after a voicemail greeting before a call that may leave no message hangs up (keepToVoicemailRule): someone may yet pick up as it ends. */
const FORBIDDEN_VOICEMAIL_QUIET_MS = 2_000;
const FORBIDDEN_VOICEMAIL_NOISY_MS = 8_000;
const NONE_FORCED: ReadonlySet<number> = new Set();
const MACHINE_NOTE = 'carrier detected an automated greeting';

export interface SessionSetup {
  callId: string;
  instructions: string;
  backOffice: string;
  voice: string;
  maxSeconds: number;
  pricePerMinuteCents: number;
  /** Scheduled and incoming calls cannot assume someone is watching and ready to answer questions. */
  unattended?: boolean;
  /** Telnyx's id for the phone leg: known up front for inbound calls, after dialing for outbound. */
  controlId?: string;
  /** We picked up their call, so we speak first, the moment the line is live. */
  answering?: boolean;
  /** Where Telnyx streams the call's audio, to reattach it after a reset. */
  streamUrl?: string;
  /** Per-call secrets (account PINs) to mask in the stored transcript. */
  redact?: string[];
  /**
   * Keypad presses go out as tones in our own audio instead of Telnyx send_dtmf. Set for calls
   * whose other side isn't a +1 number: some international routes drop send_dtmf's RFC 2833
   * events (voice/dtmf.ts).
   */
  inbandKeys?: boolean;
  /**
   * A short beep in our audio after each key the caller presses, so a person on the line hears it
   * go in; send_dtmf alone is silent to them. Set for answered calls (a collect call's "press 1").
   */
  keyBeep?: boolean;
  /** Who can be patched into the call (call4me's user), from which number, and where their leg reports. */
  person?: { name: string; phone: string | null; from: string; webhookUrl: string; connectWhen?: string | null; listenIn?: boolean };
  /** The people the caller works for (who the call is for, the account owner, whoever joins), whose names it never answers to (person-guard.ts). */
  principals?: string[];
  /** Zero data retention (services/zdr.ts): no call content in logs. */
  zdr?: boolean;
  /** The numbers in the caller's task and its callback number, to check its readings of them against (number-guard.ts). */
  numbers?: string[];
  /**
   * An incoming call's open tasks told to its back office by name only (services/dialer.ts
   * answerInbound): task number `first` is ids[0]. open_task brings one to the caller, in full;
   * `opened` are the ones brought up so far.
   */
  taskLookup?: { first: number; ids: string[]; opened?: string[] };
  /** How many updates the user has sent the caller mid-call (steer), each now part of `instructions`. */
  steered?: number;
  /**
   * place_call's wait_for_person_seconds: hang up when no person has come on this long after pickup
   * (checkPersonWait). The caller keeps no time, so a limit written only into its task went unkept.
   */
  waitForPersonSeconds?: number | null;
  /** The task's text when it may forbid leaving a voicemail or a number on one, for the session to read while the phone rings (readVoicemailRule). */
  voicemailRule?: string | null;
  /** What it read: this call leaves no voicemail (keepToVoicemailRule). */
  noVoicemail?: boolean;
  /** And this: a voicemail it leaves gives no callback number (voicemailMessage). */
  noVoicemailNumber?: boolean;
}

type Stored = SessionSetup;

/** Where the user ended a call from (hangUpForUser): their agent or the REST API, or a call page on the website. */
export type HangUpFrom = 'agent' | 'site';

/**
 * A voice session starting up to take over the call before the live one expires (maybeRollLive).
 * It hears nothing from the call until it does, and nothing it says reaches the call.
 */
type Standby = {
  ws: WebSocket | null;
  /** When it was dialed. */
  since: number;
  /** Where the call stood when its history was taken, once its socket was up: when, the transcript's lines and the last one's length, and whether on hold. */
  seen: { at: number; lines: number; chars: number; holding: boolean } | null;
  /** The phone's latest frames and when each came, so it hears the line from where it takes over. */
  frames: { audio: string; at: number }[];
  started: { at: number; endsAt: number } | null;
};

type LiveEvent =
  | { type: 'session.started'; session: { id: string; expires_at?: number } }
  | { type: 'session.output_audio.delta'; delta: string }
  | { type: 'session.input_transcript.delta'; delta: string }
  | { type: 'session.output_transcript.delta'; delta: string }
  | { type: 'session.delegation.created'; delegation: { id: string; target: string } }
  | { type: 'response.event'; delegation_id: string; event: { type: string; item?: { type: string; call_id: string; name: string; arguments: string } } }
  | { type: 'session.closed'; reason: string; usage?: { seconds: number } }
  | { type: 'error'; error: { code?: string; message: string } }
  | { type: string };

type TelnyxFrame =
  | { event: 'connected' }
  | { event: 'start'; stream_id: string; start?: { call_control_id?: string } }
  | { event: 'media'; media: { track?: string; payload: string } }
  | { event: 'dtmf'; dtmf?: { digit: string } }
  | { event: 'stop' }
  | { event: 'mark'; mark?: { name?: string } }
  | { event: string };

export class VoiceSession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withPostgres(env));
  }
  private setup: Stored | null = null;
  private phone: WebSocket | null = null;
  private live: WebSocket | null = null;
  private liveReady = false;
  /** The silent-pickup nudge is set for this voice session (nudgeWhenSilent). */
  private nudgeScheduled = false;
  private answered = false;
  /** This instance took over a call already in progress (the previous one was reset). */
  private resumed = false;
  private liveStarting: Promise<void> | null = null;
  /** An answering call's voice session opening before pickup (prewarmLive), which startLive waits on. */
  private prewarming: Promise<void> | null = null;
  /** GPT-Live's socket dialed before the call's setup came in (preconnect), until an open takes it. */
  private preconnected: Promise<Response> | null = null;
  private liveConnectAbort: AbortController | null = null;
  /** When each milestone happened, logged as one line per step so a broken call shows where it stopped. */
  private answeredAt = 0;
  private liveStartedAt = 0;
  /** When the live voice session expires (sessionEndsAt). */
  private liveEndsAt = 0;
  private standby: Standby | null = null;
  /** The next look for a rollover's quiet moment, once one is due (maybeRollLive). */
  private rollTimer: ReturnType<typeof setTimeout> | null = null;
  private rollovers = 0;
  /** GPT-Live sent an error on the live session: if it then closes, it said why. */
  private liveErrored = false;
  /** The session not yet started was turned away as GPT-Live was overloaded (LIVE_OVERLOADED). */
  private liveOverloaded = false;
  /** Sockets dialed for the session starting now (LIVE_START_ATTEMPTS); a session starting resets it. */
  private startAttempts = 0;
  /** A voice session that ended mid-call being replaced (rollOver): why it ended, and the hangup if no replacement starts in time. */
  private replacing: { why: string; timer: ReturnType<typeof setTimeout> } | null = null;
  /** The call clock's latest notice, and the person's answers to ask_user, for a session that takes the call over. */
  private lastTimeNote: string | null = null;
  private answers: { id: string; question: string; answer: string }[] = [];
  /** The limit last put on the call's row (publishLimit), so a heartbeat that changes nothing writes nothing. */
  private publishedLimit: number | null = null;
  /** Hold changes not yet written to the call's row, oldest first (writeHolds), and the write under way. */
  private holdWrites: HoldChange[] = [];
  private holdWriting: Promise<void> = Promise.resolve();
  private holdWritesSaved = false;
  private framesIn = 0;
  /** Frames in a row from pickup too short to be PCMU (FOREIGN_FRAMES), until a full one shows it is. */
  private shortFrames = 0;
  /** The call's audio has shown itself PCMU, or not: no more frames are measured. */
  private formatKnown = false;
  /** The call is failing on audio the caller can't hear: none of it reaches the voice model meanwhile. */
  private foreignAudio = false;
  /** The call's audio has reached us and that's recorded (or being recorded): it is billable. */
  private audioRecorded = false;
  /** When the phone last carried audible sound (their speech, a recording, hold music). */
  private themAudibleAt = 0;
  /** When this instance got its first frame of the answered call: a reset starts a new one, deaf to the line before it. */
  private firstFrameAt = 0;
  private framesOut = 0;
  private ended = false;
  private pendingAudio: string[] = [];
  private transcript: TranscriptLine[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private heardThem = false;
  /** Wall-clock time when the audio already sent to Telnyx will finish playing. */
  private playbackEndsAt = 0;
  /** Where the caller's audio reached the phone too late to play on time (playout.ts). */
  private playout = new Playout();
  /** The phone audio sent into the current voice session, against GPT-Live's input pace. */
  private inputPace = new InputPace();
  /** What this session did over the last stretch, logged as counts and sizes (tally.ts). */
  private tally = new Tally();
  /** A reattach of the phone stream under way here (recoverStream). */
  private reattaching = false;
  /** Resolves the reattach's wait for Telnyx's streaming.stopped (/stream-stopped). */
  private streamStopped: (() => void) | null = null;
  /** When the last reattach's start went through, and how many stops just after one were taken as the stream's (REATTACH_STOP_GRACE_MS). */
  private reattachStartedAt = 0;
  private reattachStops = 0;
  /** When the caller's last audible words finish playing; GPT-Live streams silence nonstop, so playback alone never goes quiet. */
  private speechEndsAt = 0;
  /** Until when keypad tones are playing; the caller's audio is held off the line until then. */
  private keysPlayingUntil = 0;
  private lastOutputAt = 0;
  /** The caller's speech that may say nothing to whoever hears it ("mm-hmm" on an automated line or over a person still talking, a lone "[sigh]") waits here until its words are known (hearer). */
  private fillerGate = new FillerGate();
  private endingCall = false;
  /** The hang-up end_call scheduled once the goodbye has played, while an update from the user may still call it off (steer). */
  private endCallTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the user's latest update came in, until an end_call has waited for it (updateUnsaid). */
  private updateAt = 0;
  /** Back-office bookkeeping for starting it ourselves when the voice model skips a hand-off (handoff.ts). */
  private backOfficeBusy = false;
  /** This call leaves no voicemail and a greeting asked for a message: the caller is off the line until the hang-up, or someone picks up (keepToVoicemailRule). */
  private atForbiddenVoicemail = false;
  private forbiddenTimer: ReturnType<typeof setTimeout> | null = null;
  /** Delegations the voice model started that haven't finished, by id, with when each started: one finishing clears backOfficeBusy while another runs. */
  private delegations = new Map<string, number>();
  private lastHandoffAt = 0;
  private forcedHandoffs = new Set<number>();
  private menuRecovery = new MenuRecovery();
  /**
   * Keys on an international call go as tones in our own audio (Stored.inbandKeys), since some
   * routes there drop Telnyx's RFC 2833 key events: UAE menus never heard them. Others carry the
   * events and not the tones: September Hotel Thessaloniki's phone system played its menu on through
   * both tones of its "press 1", each in the call's recording at normal level (call_ghv3jeflp0erg8il,
   * Nov 18). US menus can miss the events too: AIT Seattle's after-hours line answered every "press 1"
   * with "You've made an invalid selection" (call_4nsxcw9h2bciewjt, Dec 5). So on any call, once a
   * menu plays again and gets the key it was just sent, keys go the other way, until a menu comes back
   * for its key again.
   */
  private keysSwapped = false;
  private forcedMenus = 0;
  /** The back office is choosing a menu's key; started by the session, so it has no delegation of its own. */
  private choosingKey = false;
  /** When a key went in, and until when the caller waits for the menu's answer to it. */
  private keySentAt = 0;
  private keyReplyBy = 0;
  /** When the current phone stream last sent anything, and the mark asking whether it is still there. */
  private phoneHeardAt = 0;
  /** When this instance started waiting for a call screener's question (sendMachineGuidance). */
  private screenerWaitSince = 0;
  private phoneProbe: { name: string; dueAt: number } | null = null;
  private lastTranscriptAt = 0;
  /** When each side last said something: the hard stop gives a live conversation time to finish. */
  private lastSpokeAt = { them: 0, caller: 0 };
  private handoffTimer: ReturnType<typeof setTimeout> | null = null;
  /** Checks for a callback request nobody answered, UNANSWERED_MS after the caller last spoke. */
  private unansweredTimer: ReturnType<typeof setTimeout> | null = null;
  /** The caller was told once to say its stalled voicemail message (restartStalledMessage). */
  private stallNudged = false;
  /** The user's wait for a person (checkPersonWait): its timer, and whether a person has come on. */
  private personWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private personSeen = false;
  /** Back-office functions still running (an ask_user waits on the person). Its response already reported completed. */
  private toolsRunning = 0;
  /** ask_user calls waiting on the person, by question id. */
  private waiting = new Map<string, (answer: string | null) => void>();
  /**
   * The latest question that got no answer: no later question puts the recipient through another
   * wait until the user returns, and a voice session opened since still hears that it got none.
   */
  private unanswered: string | null = null;
  /** The latest question still out to the person, and whether its one acknowledgment was sent. */
  private holding: { question: string; lines: number } | null = null;
  private holdingTimer: ReturnType<typeof setTimeout> | null = null;
  /** Ordered carrier evidence survives retries and object resets without restarting a greeting. */
  private machineState: MachineState | null = null;
  private machineUpdates: Promise<void> = Promise.resolve();
  private pendingMachineGuidance: MachineGuidance | null = null;
  /** The person's own phone leg while it rings or is on the call; the caller stays silent while they talk. */
  private personLeg: string | null = null;
  /**
   * A ring to the person is being placed (Telnyx takes about half a second to return its leg). A
   * second request in that time rang a second leg: on call_aga5g9avx2q0l0lm (Nov 27) the back office
   * and the owner's agent both rang her in the same moment, one leg hung up, and the session took
   * her off the call while she was still on the other, so the caller talked over her.
   */
  private dialingPerson = false;
  private personOn = false;
  /** Whether the business has us waiting; hold time is half price and extends the time limit. */
  private hold = new HoldMeter();
  /** The caller's readings of the numbers in its task, checked as it says them. */
  private numberGuard = new NumberGuard([]);
  private repeatGuard = new RepeatGuard();
  /** What the caller says about the people it works for: a promise to bring them on, or answering to their name (persons()). */
  private personGuard: PersonGuard | null = null;
  /** Keeps the caller's promise to bring the person on, JOIN_PROMISE_MS after it, if nothing has rung them. */
  private joinPromiseTimer: ReturnType<typeof setTimeout> | null = null;
  /** Why their leg was rung: to join (on the call once they answer) or to listen in for as long as they like. */
  private personMode: PersonMode = 'join';
  /** When the ring to join began, and the caller was asked to say who's joining (ringingMessage). */
  private ringingAt = 0;
  /** Keys relayed from the person's phone to the business, one after another. */
  private keysOut: Promise<void> = Promise.resolve();
  /** Once they've been rung, the connect condition is settled; lines already checked against it. */
  private personRung = false;
  /** A ring to join ended without them on the call: the caller stops trying to connect them on this call. */
  private personUnreachable = false;
  /** Whether this instance holds the whole transcript (it was set up here, or has read the stored one back). */
  private transcriptComplete = false;
  private connectChecked = new Set<number>();
  /** The teardown in progress, so the hangup webhook can wait for the final transcript write. */
  private closing: Promise<void> | null = null;

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.count(kind('route', url.pathname.slice(1)));
    switch (url.pathname) {
      case '/setup': {
        this.setup = (await req.json()) as Stored;
        this.numberGuard = new NumberGuard(this.setup.numbers ?? []);
        this.personGuard = null;
        this.transcriptComplete = true;
        await this.ctx.storage.put('setup', this.setup);
        if (this.setup.voicemailRule) void this.readVoicemailRule(this.setup.voicemailRule);
        return new Response('ok');
      }
      case '/control': {
        const { controlId } = (await req.json()) as { controlId: string };
        const s = await this.load();
        if (s) {
          s.controlId = controlId;
          await this.ctx.storage.put('setup', s);
        }
        return new Response('ok');
      }
      case '/preconnect':
        this.preconnect();
        return new Response('ok');
      case '/prewarm':
        await this.prewarmLive(PREWARM_WAIT_MS);
        return new Response(this.liveReady ? 'ready' : this.live ? 'starting' : 'not open');
      case '/stream':
        return this.acceptStream(req);
      case '/reset':
        // Staging only (worker.ts /voice/reset): this instance is reset as when it runs over its CPU limit.
        if (!this.env.SESSION_RESET_SECRET) return new Response('not found', { status: 404 });
        // Or its phone stream is given up as one that stopped answering, with Telnyx still holding it
        // open, so the reattach has a live stream to stop (untilStreamStopped).
        if (url.searchParams.get('stream') === 'dead') {
          if (!this.phone) return new Response('no phone stream', { status: 409 });
          await this.phoneLost(this.phone, 'the media stream stopped answering (given up by a staging test)');
          return new Response('phone stream given up');
        }
        this.ctx.abort('reset by a staging test');
        return new Response('reset');
      case '/answered': {
        this.answered = true;
        this.answeredAt = Date.now();
        this.mark('answered');
        this.startWatchdog();
        // A stream lost while it rang could not be reattached before pickup (recoverStream): now it can.
        const s = await this.load();
        if (s && !this.phone && (await this.ctx.storage.get('orphanSince'))) await this.recoverStream(s, this.answeredAt);
        await this.startLive();
        // A session opened while it rang has no time limit yet: it counts from pickup.
        await this.startTimeLimit();
        this.schedulePersonWait();
        this.nudgeWhenSilent();
        // place_call's listen_in: they hear the call from the moment the business answers.
        if (this.setup?.person?.listenIn) void this.connectPerson(undefined, 'listen');
        return new Response('ok');
      }
      case '/ended': {
        await this.shutdown('hangup webhook');
        return new Response('ok');
      }
      case '/stream-failed':
        await this.streamFailed();
        return new Response('ok');
      // Telnyx's streaming.stopped: the stream a reattach stopped is gone, so its replacement can be
      // asked for (recoverStream). Every call's stream reports it at hang-up too, to no effect here.
      case '/stream-stopped':
        this.streamStopped?.();
        return new Response('ok');
      // Zero data retention, an hour after the call ended (services/zdr.ts): the stored setup holds
      // its brief and PINs.
      case '/forget': {
        const s = await this.load();
        // Only a session still attached to a phone stream, and not yet ended, is a call that must
        // keep its setup. By the time the purge asks, this instance has long been evicted and has
        // no sockets left, so a restarted session must not refuse or the purge would never end.
        if (s && !this.ended && this.phone) return new Response('call still up', { status: 409 });
        await this.ctx.storage.deleteAll();
        this.setup = null;
        return new Response('ok');
      }
      case '/connect-person': {
        const { phone, mode } = (await req.json()) as { phone?: string; mode?: PersonMode };
        return Response.json({ message: await this.connectPerson(phone, mode) });
      }
      // Events from the person's phone name the leg they came from (webhooks.ts): one from a leg
      // that isn't theirs now, an earlier ring's or a stray, says nothing about whether they're on.
      case '/person-answered': {
        const { leg } = (await req.json().catch(() => ({}))) as { leg?: string };
        if (this.theirLeg(leg)) await this.personAnswered();
        return new Response('ok');
      }
      case '/person-key': {
        const { digit, leg } = (await req.json()) as { digit: string; leg?: string };
        if (this.theirLeg(leg)) await this.personKey(digit);
        return new Response('ok');
      }
      case '/person-left': {
        const { sip, cause, leg } = (await req.json().catch(() => ({}))) as { sip?: string | null; cause?: string | null; leg?: string };
        if (this.theirLeg(leg)) this.personLeft(sip, cause);
        return new Response('ok');
      }
      case '/hang-up': {
        // No body from a site Worker older than the voice one, mid-deploy: its hang-up came from an agent.
        const { from } = (await req.json().catch(() => ({}))) as { from?: HangUpFrom };
        return Response.json({ message: await this.hangUpForUser(from === 'site' ? 'site' : 'agent') });
      }
      case '/machine': {
        const { event, occurredAt } = (await req.json()) as { event: MachineEvent; occurredAt?: string };
        await this.machineDetected(event, occurredAt);
        return new Response('ok');
      }
      case '/answer': {
        const { id, question, answer, corrected } = (await req.json()) as { id: string; question: string; answer: string; corrected?: boolean };
        this.answerCameIn(id, question, answer, corrected === true);
        return new Response('ok');
      }
      case '/steer': {
        const { message } = (await req.json()) as { message: string };
        const steered = await this.steer(message);
        return Response.json({ message: steered.message }, { status: steered.sent ? 200 : 409 });
      }
      default:
        return new Response('not found', { status: 404 });
    }
  }

  private async load(): Promise<Stored | null> {
    if (!this.setup) {
      this.setup = (await this.ctx.storage.get<Stored>('setup')) ?? null;
      this.numberGuard = new NumberGuard(this.setup?.numbers ?? []);
      this.personGuard = null;
    }
    return this.setup;
  }

  // ---- Telnyx side

  private async acceptStream(req: Request): Promise<Response> {
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('expected a websocket', { status: 426 });
    if (this.ended) return new Response('call ended', { status: 410 });
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    this.attachPhone(server, req.headers.get(EDGE_COLO_HEADER) ?? undefined);
    // Complete Telnyx's handshake first: it waits well under the time picking a call back up takes
    // (storage, D1, a new voice session), and drops a stream that isn't answered promptly.
    this.ctx.waitUntil(this.streamAttached(server).catch((err) => console.warn('stream attach', this.setup?.callId, String(err))));
    return new Response(null, { status: 101, webSocket: client });
  }

  private attachPhone(server: WebSocket, via?: string): void {
    const previous = this.phone;
    if (previous && previous !== server) this.phoneReplaced(via);
    this.phone = server;
    this.phoneHeardAt = Date.now();
    this.phoneProbe = null;
    this.watchPhone(server);
    if (previous?.readyState === WebSocket.OPEN) previous.close(1000, 'phone stream replaced');
    server.addEventListener('message', (ev) => {
      if (this.phone === server && !this.ended) this.onPhoneFrame(typeof ev.data === 'string' ? ev.data : '');
    });
    // A stream that closes without Telnyx's "stop" is not a hang-up: the call may be reattached.
    server.addEventListener('close', () => void this.phoneLost(server, 'media stream closed'));
    server.addEventListener('error', () => void this.phoneLost(server, 'media stream error'));
  }

  /**
   * Telnyx opened a new media stream while the old one still looked open here. Its connection to
   * Cloudflare's edge drops in bursts that hit every call routed through one colo (Nov 13: YYZ
   * at 11:03 AM PT, ATL at 11:09 and 11:10), and it reconnects within a second or two. The voice
   * session belongs to the call, not to the stream. Each rebuild cost a reconnect, a session that
   * knew the conversation only from a summary, and whatever was in progress: the key Brick + Iron
   * Lofts' menu was getting was dropped 1.2s after it was asked for, and Windsor at Dogpatch's
   * session was rebuilt three times in 1.4s. Only the audio queued on the old stream is gone.
   */
  private phoneReplaced(via?: string): void {
    const now = Date.now();
    this.mark(`phone stream replaced${via ? ` via ${via}` : ''}, ${now - this.phoneHeardAt}ms after the old one's last frame`);
    this.playbackEndsAt = Math.min(this.playbackEndsAt, now);
    this.speechEndsAt = Math.min(this.speechEndsAt, now);
  }

  private async streamAttached(socket: WebSocket): Promise<void> {
    if (this.phone !== socket || this.ended) return;
    await this.ctx.storage.delete(['orphanSince', 'reattached', 'streamFailed']);
    if (!this.answered) await this.resumeIfLive();
    // Open the voice session while it rings, so it is ready the moment they pick up: opened at
    // pickup, it took 1.2-1.7s, and whoever said "hello" waited that long on top of our reply.
    // Nothing reaches either side before pickup (onPhoneFrame and the output audio check answered).
    if (this.phone === socket && !this.ended) await this.startLive();
    if (this.phone === socket) this.nudgeWhenSilent();
  }

  /** A stream reaching a fresh instance of a call whose voice session already ran: pick the call back up. */
  private async resumeIfLive(): Promise<void> {
    // A session this instance started itself is not one that ran before a reset: an incoming
    // call's opens before pickup (prewarmLive), and Telnyx's stream can attach a moment before the
    // answered webhook lands. Five callbacks from Nov 12 to 18 were taken for restarts that way, the
    // call marked as already heard from (call_a5sdu8cc7r4ix82w).
    if (this.liveStartedAt) return;
    const s = await this.load();
    if (!s || !(await this.ctx.storage.get('liveStarted'))) return;
    // Hold changes the instance before the restart couldn't write, before the hold is read back.
    const saved = (await this.ctx.storage.get<HoldChange[]>('holdWrites')) ?? [];
    this.holdWrites = [...saved, ...this.holdWrites];
    this.holdWritesSaved ||= saved.length > 0;
    if (this.holdWrites.length) await this.writeHolds(s.callId);
    const row = await callStore(this.env.DB).byId(s.callId);
    if (!row?.answered_at || !ACTIVE.includes(row.status)) return;
    this.answered = true;
    this.answeredAt = row.answered_at;
    this.hold = new HoldMeter(row.hold_since);
    this.menuRecovery.restore((await this.ctx.storage.get<KeyPress[]>('keys')) ?? []);
    this.keysSwapped = (await this.ctx.storage.get<boolean>('keysSwapped')) ?? false;
    this.resumed = true;
    this.heardThem = true;
    this.mark('resuming after the session restarted');
  }

  /**
   * Telnyx gave up on the call's media stream (streaming.failed) and none is attached here. A stream
   * that never connected reaches this session no other way: nothing marked the call's audio lost, so
   * pickup reattached nothing and the business was answered into silence. Century Center Garage's
   * stream failed to connect 3s into dialing, 9s before pickup, and the business hung up 8s after it
   * (call_phs50yanv5i0fy3s, 2026-11-19), and three calls on Nov 16 failed at pickup the same way. It is
   * lost like a stream that dropped (phoneLost): reattached once, now if answered, else at pickup.
   */
  private async streamFailed(): Promise<void> {
    if (this.phone || this.ended) return;
    const s = await this.load();
    if (!s) return;
    this.mark('telnyx could not keep the media stream, and none is attached');
    if (!(await this.ctx.storage.get('orphanSince'))) await this.ctx.storage.put('orphanSince', Date.now());
    // Telnyx has no stream left on the call to stop, so a reattach's stop brings no streaming.stopped.
    await this.ctx.storage.put('streamFailed', true);
    await this.recoverStream(s, Date.now());
  }

  /**
   * One frame of the call's audio from pickup, measured against PCMU's size. Audio in another format
   * is noise to the voice model, read as PCMU: not a word gets transcribed, the noise counts as hold
   * music, and whoever picks up is met with silence. Samitivej Hospital's carrier answered with
   * G.729 only, Telnyx could not transcode it, and the stream passed it through under the PCMU label,
   * its start frame saying PCMU all the same (call_spjnxpajgvylj78l, Dec 16, Telnyx ticket 1048648):
   * the agent said hello twice and hung up. Only the size tells, so FOREIGN_FRAMES short frames in a
   * row fail the call, free, saying why; one full frame shows the call's audio is PCMU.
   */
  private measureFormat(payload: string): void {
    const bytes = base64Bytes(payload);
    if (bytes >= PCMU_FRAME_BYTES / 2) {
      this.formatKnown = true;
      return;
    }
    if (++this.shortFrames < FOREIGN_FRAMES) return;
    this.formatKnown = true;
    this.foreignAudio = true;
    this.mark(`the phone stream's frames carry ${bytes} bytes, not PCMU's ${PCMU_FRAME_BYTES}; failing the call`);
    void this.fail(`could not hear the line: its audio came in a format other than the PCMU asked for (${bytes} bytes a frame, not ${PCMU_FRAME_BYTES}), which the caller cannot hear`);
  }

  /** The stream dropped without a hang-up: drop the voice session and let the heartbeat reattach or end the call. */
  private async phoneLost(socket: WebSocket, reason: string): Promise<void> {
    if (this.phone !== socket || this.ended) return;
    console.warn('call session lost the phone stream:', reason, this.setup?.callId);
    this.phone = null;
    this.audioRecorded = false; // A reattached stream's first audio marks the call's audio back.
    this.detachLive();
    await this.flushTranscript().catch((err) => console.warn('transcript flush', String(err)));
    if (this.phone || this.ended) return; // A new stream may have attached while the transcript saved.
    await this.ctx.storage.put('orphanSince', Date.now());
    await this.scheduleAlarm(Date.now() + 1_000);
  }

  /**
   * The voice session ended on its own, by saying so (session.closed, whose reason is `closed`) or
   * by its socket closing or failing.
   * Opened while it rang, a session nobody has spoken into yet expires after ~30s idle: a call
   * still ringing then was hung up before anyone could answer (Cody's Flores Brothers call). It
   * says "expired" before its socket closes, so guarding only the close missed every one: since
   * Oct 25 no unanswered call rang past ~30s, against the carrier's 40s. Before pickup it is
   * dropped, and pickup opens a fresh one, as before the session opened early.
   * The same expiry can land just after pickup: Restaurante Taracea answered 29.2s after its
   * session started, the session expired a second later, and the call hung up on them before
   * anyone spoke (2026-11-14). A session from before pickup expiring before anyone has spoken is
   * replaced on the spot.
   * Mid-call, one that expires or drops is replaced with one that knows the call so far (rollOver):
   * GPT-Live ends every session two hours in (SESSION_MAX_MS), and since a call keeps its session
   * across phone streams (phoneReplaced), that hung up every call past two hours, such as
   * call_f7ihvt0ubr23hf6e after its two-hour hold. Any other session ending ends the call, its
   * safety filter's ("content") among them.
   */
  private async liveEnded(reason: string, closed?: string): Promise<void> {
    if (!this.answered && !this.ended) return this.dropUnusedLive();
    if (!this.liveStartedAt && !this.ended && !this.endingCall) return this.unstartedEnded(reason, closed);
    const fromBeforePickup = this.liveStartedAt > 0 && this.liveStartedAt < this.answeredAt;
    if (closed === 'expired' && fromBeforePickup && !this.ended && !this.lastSpokeAt.them && !this.lastSpokeAt.caller) {
      this.dropUnusedLive('voice session from before pickup expired before anyone spoke; opening a new one');
      return this.startLive();
    }
    const dropped = closed === undefined || closed === 'expired' || closed === 'connection_lost';
    // A session that ends soon after it started would only fail the same way again: one GPT-Live
    // ended itself (expired) or that sent an error first, as every session did while the API's
    // credits ran out (Nov 16). A connection that just dropped, with no word from GPT-Live, gets one
    // replacement on the call's first session: erario's FedEx call (call_yo3oe3t4qkjnci9e, Nov 18)
    // lost its session 10s in and hung up, and their next call to the same menu ran fine.
    const justDropped = (closed === undefined || closed === 'connection_lost') && !this.liveErrored && this.rollovers === 0;
    if (dropped && !this.ended && !this.endingCall && this.liveStartedAt && (Date.now() - this.liveStartedAt >= ROLL_MIN_AGE_MS || justDropped) && this.rollovers < MAX_ROLLOVERS) {
      return this.rollOver(closed ?? 'its connection dropped');
    }
    await this.shutdown(reason);
  }

  /**
   * A voice session that ended after pickup without ever starting. One that dropped with no word
   * from GPT-Live, or that GPT-Live was too overloaded to start (LIVE_OVERLOADED), is dialed again
   * (LIVE_START_ATTEMPTS), keeping the phone's audio held for it, so the call's start limit decides,
   * not one bad socket. One that gave any other reason (an error), or the last attempt, ends the
   * call: unbilled when the call never had a session, as when one can't be opened at all (openFailed).
   */
  private async unstartedEnded(reason: string, closed?: string): Promise<void> {
    const live = this.live;
    this.live = null;
    this.liveReady = false;
    if (live?.readyState === WebSocket.OPEN) live.close(1000, 'session never started');
    const busy = this.liveOverloaded;
    this.liveOverloaded = false;
    const silent = (closed === undefined || closed === 'connection_lost') && !this.liveErrored;
    if ((silent || (busy && !this.liveErrored)) && this.startAttempts < LIVE_START_ATTEMPTS) {
      this.mark(`voice session never started (${busy ? 'the voice model was overloaded' : reason}); dialing another`);
      // The open that dialed it may still be finishing (openLive's last await), as in rollOver.
      await Promise.allSettled([this.liveStarting]);
      return this.startLive();
    }
    return this.openFailed(`${reason} before its session started`);
  }

  /** A voice session opened before pickup closed unused: forget it, so pickup opens another. */
  private dropUnusedLive(note = 'voice session expired before pickup; opening a new one at pickup'): void {
    const live = this.live;
    this.live = null;
    this.liveReady = false;
    this.liveStartedAt = 0;
    this.startAttempts = 0;
    this.liveOverloaded = false;
    this.nudgeScheduled = false;
    this.pendingAudio = [];
    void this.ctx.storage.delete('liveStarted');
    if (live?.readyState === WebSocket.OPEN) live.close(1000, 'expired unused');
    this.mark(note);
  }

  /** Socket state belongs to one phone stream; none of it may leak into its replacement. */
  private detachLive(): void {
    this.liveConnectAbort?.abort();
    this.dropStandby();
    const live = this.live;
    this.live = null;
    this.liveReady = false;
    this.nudgeScheduled = false;
    this.resumed ||= this.liveStartedAt > 0;
    this.pendingAudio = [];
    this.playbackEndsAt = 0;
    this.speechEndsAt = 0;
    this.keyReplyBy = 0;
    this.resetSessionState();
    if (live?.readyState === WebSocket.OPEN) live.close(1000, 'phone stream lost');
  }

  /**
   * State that belongs to one voice session's socket: its back office's work. The phone's playback
   * clocks belong to its stream (detachLive), and a menu waiting on a key's answer (keyReplyBy) to the call.
   */
  private resetSessionState(): void {
    this.lastOutputAt = 0;
    this.fillerGate = new FillerGate();
    this.liveErrored = false;
    this.liveOverloaded = false;
    this.backOfficeBusy = false;
    this.delegations.clear();
    this.choosingKey = false;
  }

  private recordAudio(callId: string): void {
    this.audioRecorded = true;
    void callStore(this.env.DB).audioArrived(callId, Date.now()).catch((err) => console.warn('audio arrival write failed', callId, String(err)));
  }

  private onPhoneFrame(raw: string): void {
    let frame: TelnyxFrame;
    try {
      frame = JSON.parse(raw) as TelnyxFrame;
    } catch {
      this.count('phone unreadable', raw.length);
      return;
    }
    this.count(kind('phone', frame.event), raw.length);
    this.phoneHeardAt = Date.now();
    this.phoneProbe = null;
    if (frame.event === 'media') {
      const payload = (frame as { media: { payload: string } }).media.payload;
      // Ringback counts too: it shows the stream reaches us. A call answered without any audio
      // ever arriving is ended as failed and not billed (callStore.finish).
      if (!this.audioRecorded && this.setup) this.recordAudio(this.setup.callId);
      if (!this.answered) return; // ringback and early media are not the other person
      if (!this.formatKnown) this.measureFormat(payload);
      if (this.foreignAudio) return;
      if (this.framesIn++ === 0) this.mark('first audio from phone');
      this.firstFrameAt ||= Date.now();
      this.playout.phoneFrame(Date.now());
      if (this.liveReady) this.sendInput(payload);
      else if (this.pendingAudio.length < 250) this.pendingAudio.push(payload); // ~5s at 20ms frames
      if (this.standby && this.standby.frames.push({ audio: payload, at: Date.now() }) > STANDBY_FRAMES) this.standby.frames.shift();
      if (pcmuAudible(payload)) {
        // Telnyx sends frames all along, silence too: these are the ones with sound in them.
        this.count('phone audible');
        this.themAudibleAt = Date.now();
        // Ringback or music after a key, with nothing said: a transfer waiting on someone (HoldMeter.afterKey).
        if (this.keySentAt && !this.personOn) this.trackHold(this.hold.afterKey(this.keySentAt, this.themAudibleAt));
        // Music or ringback from pickup, with nothing said: a queue that answered without a greeting
        // (HoldMeter.afterPickup). Not on a call coming in, whose wordless caller is hung up on.
        else if (!this.heardThem && !this.setup?.answering && !this.personOn) this.trackHold(this.hold.afterPickup(this.answeredAt, this.themAudibleAt));
      }
    } else if (frame.event === 'stop') {
      // A reattach's own stop (recoverStream) comes down whatever stream Telnyx has on the call,
      // one that reconnected while the stop was on its way included: that stream is gone, the call
      // is not, and the reattach brings the next one. A hang-up meanwhile still ends the call
      // through its webhook (/ended).
      if (this.reattaching && this.phone) return void this.phoneLost(this.phone, "stopped by the reattach's own stop");
      // Or just after it finished (REATTACH_STOP_GRACE_MS): the stream is reattached again.
      if (this.phone && Date.now() - this.reattachStartedAt < REATTACH_STOP_GRACE_MS && this.reattachStops++ < REATTACH_STOPS_FORGIVEN) {
        return void this.phoneLost(this.phone, 'stopped just after a reattach');
      }
      void this.shutdown(STREAM_STOPPED);
    }
  }

  /** Once a second while `socket` is the phone: frames stopped, ask with a mark; no mark back, the stream is gone. */
  private watchPhone(socket: WebSocket): void {
    const due = Date.now() + 1_000;
    setTimeout(() => {
      if (this.ended || this.phone !== socket) return;
      const now = Date.now();
      this.tally.late(Math.max(0, now - due));
      this.count('phone check');
      if (this.phoneProbe && now >= this.phoneProbe.dueAt) return void this.phoneLost(socket, 'the media stream stopped answering');
      if (!this.phoneProbe && this.answered && now - this.phoneHeardAt >= PHONE_QUIET_MS) {
        this.phoneProbe = { name: `alive-${now}`, dueAt: Math.max(now, this.playbackEndsAt) + MARK_REPLY_MS };
        this.sendPhone({ event: 'mark', mark: { name: this.phoneProbe.name } });
      }
      this.watchPhone(socket);
    }, 1_000);
  }

  private sendPhone(msg: { event: string; [field: string]: unknown }): void {
    if (this.phone?.readyState !== WebSocket.OPEN) return;
    const body = JSON.stringify(msg);
    this.phone.send(body);
    this.count(kind('to phone', msg.event), body.length);
  }

  // ---- GPT-Live side

  /** One voice session at a time: the answered webhook and a stream attaching can both ask for it. */
  private startLive(): Promise<void> {
    this.liveStarting ??= (async () => {
      await this.prewarming;
      await this.openCurrentPhone();
    })().finally(() => {
      this.liveStarting = null;
    });
    return this.liveStarting;
  }

  /**
   * Answering a call, open the voice session before picking up, so it can speak the moment the
   * call connects: opened once the phone stream attached after pickup, it took about 1.7s, and
   * callers heard silence before the greeting (Rubin's callbacks).
   *
   * Waits up to `waitMs` for the socket to open and the session's start to be sent, not for the
   * session to start: GPT-Live starts it while Telnyx picks up. Over 47 callbacks (Nov 15 to 18)
   * GPT-Live took 0.25-1.3s from its socket opening to the session starting (median 0.7s), and the
   * first phone audio came 0.9-3.5s after that start, when we answered (median 1.5s): the greeting
   * waits for the phone anyway (nudgeWhenSilent). Waiting on the start only made the caller ring
   * longer, and callers hang up in the first ring: call_um9umnbavygg7u6z hung up 2.5s in, and we
   * answered 3.0s in. A failed or slow open is not the call's failure: the phone stream opens one
   * after pickup as before.
   */
  private async prewarmLive(waitMs: number): Promise<void> {
    const s = await this.load();
    if (!s?.answering || this.live || this.ended || this.answered) return;
    const opening = (this.prewarming ??= this.openLive({ prewarm: true }).finally(() => {
      this.prewarming = null;
    }));
    await Promise.race([opening, new Promise((resolve) => setTimeout(resolve, waitMs))]);
  }

  /**
   * Answering a call, dial GPT-Live while the worker still reads what the call's setup is made of:
   * the socket takes 0.1-0.7s to open and only the session's start needs the setup, so the
   * prewarm's open (openLive) takes a socket already open, or nearly. The open that takes it
   * reports a failed dial; a call that isn't picked up closes it unused (teardown).
   */
  private preconnect(): void {
    if (this.preconnected || this.live || this.ended) return;
    const dialing = this.connectLive();
    this.preconnected = dialing;
    this.ctx.waitUntil(Promise.allSettled([dialing]));
  }

  /** Dials GPT-Live's socket; a teardown or a lost phone stream meanwhile aborts the dial. */
  private async connectLive(): Promise<Response> {
    const connecting = new AbortController();
    this.liveConnectAbort = connecting;
    try {
      return await fetch(OPENAI_LIVE_URL, { headers: { upgrade: 'websocket', authorization: `Bearer ${this.env.OPENAI_API_KEY}` }, signal: connecting.signal });
    } finally {
      if (this.liveConnectAbort === connecting) this.liveConnectAbort = null;
    }
  }

  /** An open dropped with the phone that asked for it (phoneLost) is retried for the phone attached since. */
  private async openCurrentPhone(): Promise<void> {
    while (this.phone && !this.ended && !this.live) {
      const phone = this.phone;
      await this.openLive();
      if (this.phone === phone) return;
    }
  }

  private async openLive(opts: { prewarm?: boolean } = {}): Promise<void> {
    const s = await this.load();
    const phone = this.phone;
    const prewarm = Boolean(opts.prewarm);
    if (!s || this.live || this.ended) return;
    if (!prewarm && (!phone || phone.readyState !== WebSocket.OPEN)) return;
    // Still wanted: a phone stream to serve, which may have replaced the one it was opened for
    // (phoneReplaced), or, opened before pickup, the call itself.
    const current = () => !this.ended && !this.live && (prewarm || this.phone?.readyState === WebSocket.OPEN);
    // A reset instance has the call so far only in D1 until its first flush.
    const stored = this.resumed && !this.transcriptComplete ? await callStore(this.env.DB).byId(s.callId) : null;
    if (!current()) return;
    // A socket dialed ahead (preconnect) serves one open; any later one dials its own.
    const preconnected = this.preconnected;
    this.preconnected = null;
    this.mark(`${prewarm ? 'live connecting (prewarm)' : 'live connecting'}${preconnected ? ' on the socket dialed ahead' : ''}`);
    let res: Response;
    try {
      res = await (preconnected ?? this.connectLive());
    } catch (err) {
      if (prewarm) return console.warn('prewarm could not open GPT-Live', String(err));
      if (this.phone === phone && !this.ended) await this.openFailed(`could not open GPT-Live: ${String(err)}`);
      return;
    }
    this.mark(`live connect ${res.status}`);
    const ws = res.webSocket;
    // The network await can outlive the phone stream or the entire call. Never install its
    // result on a different phone, and never let its errors end that phone's call.
    if (!current()) {
      if (ws) {
        ws.accept();
        ws.close(1000, 'phone stream no longer current');
      }
      return;
    }
    if (!ws) {
      const why = `could not open GPT-Live: ${res.status} ${(await res.text()).slice(0, 300)}`;
      if (prewarm) return console.warn('prewarm', why);
      if (this.phone !== phone || this.ended) return;
      console.error(why);
      await this.openFailed(why);
      return;
    }
    ws.accept();
    this.live = ws;
    this.startAttempts++;
    this.watchLive(ws);
    // A socket that opened but whose session never starts is given up on like one that dropped (unstartedEnded).
    setTimeout(() => {
      if (this.live !== ws || this.liveReady || this.ended) return;
      this.mark(`voice session did not start within ${LIVE_START_ATTEMPT_MS / 1000}s of its socket opening`);
      void this.liveEnded('the voice model did not start its session');
    }, LIVE_START_ATTEMPT_MS);
    // A session taking the call over mid-way gets it as it stands once the socket is up: what was
    // said or told while it dialed, to no session at all, is in it.
    const sofar = this.transcriptComplete ? this.transcript : stored?.transcript ? (JSON.parse(stored.transcript) as TranscriptLine[]) : [];
    this.sendLive(this.sessionStart(s, this.resumed ? this.callSoFar(sofar) : []));
    await this.startTimeLimit();
  }

  /**
   * A voice session that couldn't be opened. A call that never had one fails, unbilled. One that
   * was replacing a session that ended mid-call (rollOver) ends the way that session's end did
   * before replacements, billed: the call itself went through.
   */
  private openFailed(why: string): Promise<void> {
    if (this.replacing) return this.shutdown(`${why}, replacing the voice session that ended (${this.replacing.why})`);
    return this.fail(why);
  }

  /**
   * A voice session's socket. Its events are the call's while it is the live session (onLive), a
   * replacement's while it starts up to take over (onStandby), and nobody's once it has been
   * replaced or dropped (phoneLost): none of those ends anything.
   */
  private watchLive(ws: WebSocket): void {
    ws.addEventListener('message', (ev) => {
      if (this.ended) return;
      const raw = typeof ev.data === 'string' ? ev.data : '';
      if (this.live === ws) void this.onLive(raw);
      else if (this.standby?.ws === ws) this.onStandby(raw);
    });
    ws.addEventListener('close', (ev) => {
      // The code and reason are all a socket that drops without a session.closed says about why.
      // After the call ends it closes anyway: GPT-Live drops it (1006) once told session.close.
      const how = `code ${ev.code}${ev.reason ? ` "${ev.reason.slice(0, 200)}"` : ''}${ev.wasClean ? '' : ', not clean'}`;
      if (this.live === ws) {
        if (!this.ended) this.mark(`voice model socket closed: ${how}`);
        void this.liveEnded('the voice model disconnected');
      } else if (this.standby?.ws === ws) this.dropStandby(`its socket closed (${how})`);
    });
    ws.addEventListener('error', (ev) => {
      if (this.live === ws) {
        if (!this.ended) this.mark(`voice model socket failed: ${(ev as ErrorEvent).message || 'no message'}`);
        void this.liveEnded('the voice model connection failed');
      }
      else if (this.standby?.ws === ws) this.dropStandby('its socket failed');
    });
  }

  /** The call's own instructions, and for a session that takes the call over mid-way, `input`: the call so far (callSoFar). */
  private sessionStart(s: Stored, input: LiveInput[]) {
    return {
      type: 'session.start',
      session: {
        model: this.env.VOICE_MODEL || 'gpt-live-1.1',
        instructions: s.instructions,
        ...(input.length ? { input } : {}),
        audio: { format: { type: 'audio/pcmu', rate: 8000 }, output: { voice: s.voice } },
        delegation: {
          type: 'responses',
          responses: {
            model: this.env.BACK_OFFICE_MODEL || 'gpt-5.5',
            instructions: s.backOffice,
            tools: s.taskLookup ? [...BACK_OFFICE_TOOLS, OPEN_TASK_TOOL] : BACK_OFFICE_TOOLS,
            tool_choice: 'auto',
            parallel_tool_calls: false,
            reasoning: { effort: 'low' },
            text: { verbosity: 'low' },
          },
        },
      },
    };
  }

  /**
   * Where the call stands, for a session that takes it over mid-way (resumeInput): what the
   * sessions before it were told that still stands, the person's answers among it (one said only
   * as "say it now" commentary was lost with the session it went to), and the call clock's latest
   * notice, which stands until the next.
   */
  private callSoFar(transcript: TranscriptLine[]): LiveInput[] {
    const owner = this.setup?.person?.name;
    const asked = this.waiting.size ? this.holding?.question : undefined;
    return resumeInput({
      transcript,
      holdSince: this.hold.holdingSince(),
      keys: this.menuRecovery.history(),
      standing: [
        this.unanswered !== null ? noAnswer(this.unanswered) : '',
        ...this.answers.slice(-3).map((a) => `${owner ?? 'The person you work for'} answered "${a.question.slice(0, 300)}": ${a.answer.slice(0, 300)}. If you haven't passed that on yet, do it as soon as you can.`),
        asked ? `A question is out to ${owner ?? 'the person you work for'}: "${asked.slice(0, 300)}". Their answer is passed to you the moment it comes in.` : '',
        owner && this.personOn ? joinedMessage(owner) : owner && this.personUnreachable ? unreachableMessage(owner) : '',
        this.lastTimeNote ?? '',
      ].filter(Boolean),
      now: Date.now(),
    });
  }

  /** When a session that started at `startedAt` expires. Staging's VOICE_SESSION_SECONDS stands in for GPT-Live's limit, to test rollovers. */
  private sessionEndsAt(session: { id: string; expires_at?: number }, startedAt: number): number {
    const staged = Number(this.env.VOICE_SESSION_SECONDS);
    if (staged > 0) return startedAt + staged * 1000;
    if (session.expires_at === undefined) return startedAt + SESSION_MAX_MS;
    const [shortest, longest] = SESSION_LENGTH_RANGE_MS;
    const length = session.expires_at * 1000 - startedAt;
    if (length >= shortest && length <= longest) return startedAt + length;
    this.mark(`voice session ${session.id} expires_at ${session.expires_at} is ${Math.round(length / 1000)}s from its start; planning on ${SESSION_MAX_MS / 1000}s`);
    return startedAt + SESSION_MAX_MS;
  }

  /**
   * Hard stop a little before Telnyx's own time limit, with a heads-up to wrap up first. Kept
   * across resets: it counts from pickup, not from this instance nor from the ringing (the
   * session opens while it rings), so it is set once the call is answered. Also arms the heartbeat.
   */
  private async startTimeLimit(): Promise<void> {
    const s = await this.load();
    if (s && this.answeredAt && !(await this.ctx.storage.get('wrapAt'))) {
      await this.ctx.storage.put('wrapAt', this.answeredAt + Math.max(30, s.maxSeconds - 45) * 1000);
    }
    await this.scheduleAlarm();
  }

  /** Phone audio into the voice session, metered against GPT-Live's input pace (input-pace.ts). */
  private sendInput(audio: string): void {
    this.sendLive({ type: 'session.input_audio.append', audio });
    const burst = this.inputPace.sent(Date.now(), pcmuMs(audio));
    if (burst) this.mark(`phone audio ran ${burst.overMs}ms past the voice model's input pace: ${burst.sentMs}ms of it in ${burst.wallMs}ms, longest pause between frames ${burst.longestPauseMs}ms`);
  }

  /**
   * To the live voice session. A replacement starting up (openStandby) has the call as it stood
   * when its history was taken: anything else the live one is told after that, a time note, the
   * person's answer, the person joining, leaves the replacement behind, so it is dropped and a later
   * look starts one whose history has it. Replaying what was sent would need the messages bound to
   * the old socket (function results, back-office responses) told apart from the rest, and would
   * hand over "say it now" notes seconds late, after the old session may have said them.
   */
  private sendLive(msg: { type: string; [field: string]: unknown }): void {
    if (this.standby?.seen && msg.type !== 'session.input_audio.append') this.dropStandby(`the live session was told something while it started (${msg.type})`);
    if (this.live?.readyState !== WebSocket.OPEN) return;
    const body = JSON.stringify(msg);
    this.live.send(body);
    this.count(kind('to live', msg.type), body.length);
  }

  private async onLive(raw: string): Promise<void> {
    let ev: LiveEvent;
    try {
      ev = JSON.parse(raw) as LiveEvent;
    } catch {
      this.count('live unreadable', raw.length);
      return;
    }
    this.count(kind('live', ev.type), raw.length);
    switch (ev.type) {
      case 'session.started': {
        const live = this.live;
        const session = (ev as { session: { id: string; expires_at?: number } }).session;
        this.liveReady = true;
        this.liveStartedAt = Date.now();
        this.startAttempts = 0;
        this.liveEndsAt = this.sessionEndsAt(session, this.liveStartedAt);
        if (this.replacing) clearTimeout(this.replacing.timer);
        this.replacing = null;
        void this.ctx.storage.put('liveStarted', true);
        // Its id is what OpenAI needs to look into a session, such as one its safety filter ended.
        this.mark(`live session ${session.id} started, expiring in ${Math.round((this.liveEndsAt - this.liveStartedAt) / 1000)}s; flushing ${this.pendingAudio.length} buffered frames`);
        this.inputPace = new InputPace();
        for (const a of this.pendingAudio) this.sendInput(a);
        this.pendingAudio = [];
        await this.queueMachineUpdate(() => this.sendMachineGuidance());
        if (this.live === live) this.nudgeWhenSilent();
        break;
      }
      case 'session.output_audio.delta': {
        // After the hang-up hand-off the goodbye has already been said; anything more is
        // the model filling the silence before the line drops, so it never reaches the phone.
        // Before pickup the session is only warming up: nothing it says is heard. With the person on
        // the call, the caller can't hear them, so anything it says would be said over them (joinedMessage).
        if (!this.answered || this.endingCall || this.personOn || Date.now() < this.keysPlayingUntil || this.offLine()) {
          this.fillerGate.reset();
          break;
        }
        const e = ev as { delta: string };
        // The voice model is speaking, whether or not this reaches the line: barge-in reads this.
        this.lastOutputAt = Date.now();
        const line = this.hearer();
        this.gated(this.fillerGate.audio(e.delta, pcmuAudible(e.delta), line), line);
        break;
      }
      case 'session.input_transcript.delta': {
        if (!this.heardThem) this.mark('first words from them');
        this.heardThem = true;
        const delta = (ev as { delta: string }).delta;
        this.appendTranscript('them', delta);
        if (delta) this.menuRecovery.observe(delta, Date.now());
        if (delta && Date.now() - this.keySentAt >= KEY_TRANSCRIPT_LAG_MS) this.keyReplyBy = 0;
        if (this.pendingMachineGuidance === 'screening') void this.queueMachineUpdate(() => this.sendMachineGuidance());
        this.keepToVoicemailRule();
        this.trackHold(this.hold.them(delta, Date.now(), Date.now() < this.speechEndsAt));
        this.sayAgain(this.numberGuard.them(delta));
        this.persons().them(delta);
        this.scheduleHandoffCheck();
        this.scheduleUnansweredCheck();
        this.scheduleHoldingLine();
        // Barge-in: GPT-Live stops generating when talked over, but audio already queued at
        // Telnyx keeps playing. If the model has gone quiet while playback is still ahead,
        // that queued audio is stale: flush it.
        const now = Date.now();
        if (now - this.lastOutputAt > 400 && this.playbackEndsAt - now > 300) {
          this.sendPhone({ event: 'clear' });
          this.playbackEndsAt = now;
        }
        break;
      }
      case 'session.output_transcript.delta':
        // What the caller says while the person is on never reaches the line, so it isn't the call's.
        if (this.answered && !this.endingCall && !this.personOn) {
          const delta = (ev as { delta: string }).delta;
          // Kept off a menu's line, a key the caller announces ("pressing 3") still needs pressing.
          const offLine = this.offLine();
          if (!offLine) this.appendTranscript('caller', this.fillerGate.hear(delta, this.hearer()));
          if (delta) this.menuRecovery.observeCaller(delta, Date.now());
          if (!offLine) {
            this.trackHold(this.hold.caller(delta, Date.now()));
            this.sayAgain(this.numberGuard.caller(delta));
            this.heardTwice(this.repeatGuard.caller(delta));
            this.personSaid(this.persons().caller(delta));
          }
          this.scheduleHandoffCheck();
          this.scheduleUnansweredCheck();
          this.scheduleHoldingLine();
        }
        break;
      case 'session.delegation.created':
        this.backOfficeBusy = true;
        this.lastHandoffAt = Date.now();
        this.delegations.set((ev as { delegation: { id: string } }).delegation.id, this.lastHandoffAt);
        // The delegation may carry what the voice model asked for: only its id for zero data retention.
        console.log('delegation', this.setup?.zdr ? (ev as { delegation: { id: string } }).delegation.id : JSON.stringify((ev as { delegation: unknown }).delegation));
        break;
      case 'response.event': {
        const e = ev as { delegation_id: string; event: { type: string; item?: { type: string; call_id: string; name: string; arguments: string } } };
        // A line the back office writes is the caller's to say, even to a menu.
        if (e.event.type === 'response.output_text.delta') {
          this.choosingKey = false;
          this.keyReplyBy = 0;
        }
        if (e.event.type === 'response.output_item.done' && e.event.item?.type === 'function_call') {
          // With the call's id: on a busy account, an id-less line can't be tied to the menu it answered.
          // A zero data retention call's arguments (questions, keypad digits) stay out of the logs.
          console.log('back office call', this.setup?.callId ?? '', e.event.item.name, this.setup?.zdr ? '' : e.event.item.arguments);
          this.toolsRunning++;
          const item = e.event.item;
          // Any tool but a key press means the menu's choice went elsewhere: no key is coming, so the
          // caller is heard again now, not once that tool returns. ask_user waits up to two minutes:
          // a menu handed to it kept the caller off USAA's line that long, through the representative's
          // "could I get your first and last name", until they hung up (call_bmnxqnmwh773hu8l).
          if (item.name !== 'press_digits') this.choosingKey = false;
          try {
            await this.runTool(item);
          } finally {
            this.toolsRunning--;
            // The key is in. GPT-Live may never report the response that follows a tool result, so the
            // choice ends here, not at that response.
            if (!this.toolsRunning) this.choosingKey = false;
            this.scheduleHandoffCheck();
          }
        } else if (e.event.type === 'response.completed' || e.event.type === 'response.failed' || e.event.type === 'error') {
          this.backOfficeBusy = false;
          this.delegations.delete(e.delegation_id);
          if (!this.toolsRunning) this.choosingKey = false;
          this.scheduleHandoffCheck();
          console.log('back office', e.event.type);
        }
        break;
      }
      case 'error': {
        const e = ev as { error: { code?: string; message: string } };
        console.warn('gpt-live error', this.setup?.callId, e.error.code, e.error.message);
        if (!this.liveStartedAt && LIVE_OVERLOADED.test(e.error.message)) this.liveOverloaded = true;
        else this.liveErrored = true;
        break;
      }
      case 'session.closed': {
        const why = (ev as { reason: string }).reason;
        await this.liveEnded(`the voice model closed the session (${why})`, why);
        break;
      }
    }
  }

  // ---- rolling over to a new voice session

  /**
   * Replace the voice session before GPT-Live expires it, at a moment nobody will notice: in its
   * last 20 minutes (of 120), on hold with the line quiet; in its last 8, at any moment quiet both
   * ways; either with nothing under way on its socket (rollBlocked). A replacement starts alongside
   * it (openStandby) and takes over once started (promoteStandby). Checked on each heartbeat, and
   * every ROLL_CHECK_MS once due; a session that expires anyway is replaced then (liveEnded).
   */
  private maybeRollLive(now: number): void {
    this.count('roll check');
    if (this.standby && now - this.standby.since >= STANDBY_START_LIMIT_MS) this.dropStandby(`it hadn't started ${STANDBY_START_LIMIT_MS / 1000}s after it was dialed`);
    // Its history comes from the whole transcript, which an instance reset mid-call has until its first flush only in D1.
    if (this.standby || !this.live || !this.liveReady || !this.liveEndsAt || !this.answered || this.ended || this.endingCall || !this.transcriptComplete || this.rollovers >= MAX_ROLLOVERS) return;
    const left = this.liveEndsAt - now;
    const length = this.liveEndsAt - this.liveStartedAt;
    const holdDue = left <= length * ROLL_ON_HOLD_SHARE && this.hold.holding();
    const quietDue = left <= length * ROLL_ANY_QUIET_SHARE;
    const free = !this.rollBlocked(now);
    const onHold = holdDue && now - this.lastTranscriptAt >= ROLL_HOLD_QUIET_MS && now >= this.speechEndsAt && free;
    // Their side may be talking before any of it is transcribed; on hold, that sound is the queue's music.
    const theirsAt = this.hold.holding() ? this.lastTranscriptAt : Math.max(this.lastTranscriptAt, this.themAudibleAt);
    const quiet = quietDue && now - Math.max(theirsAt, this.speechEndsAt) >= ROLL_QUIET_MS && free;
    if (onHold || quiet) {
      this.ctx.waitUntil(this.openStandby().catch((err) => console.warn('replacement voice session', this.setup?.callId, String(err))));
      return;
    }
    // Due, but not this moment: look again shortly. A conversation's pauses rarely land on a
    // heartbeat: on staging, two assistants talking for six minutes never were quiet 2s at one.
    if ((holdDue || quietDue) && !this.rollTimer) {
      this.rollTimer = setTimeout(() => {
        this.rollTimer = null;
        this.maybeRollLive(Date.now());
      }, ROLL_CHECK_MS);
    }
  }

  /** Work under way on the live session's socket, or a menu waiting on its key. */
  private liveBusy(now: number): boolean {
    const backOffice = (this.backOfficeBusy && now - this.lastHandoffAt < BACK_OFFICE_STALE_MS) || [...this.delegations.values()].some((at) => now - at < BACK_OFFICE_STALE_MS);
    return this.toolsRunning > 0 || backOffice || this.choosingKey || this.menuRecovery.pending() !== null || now < this.keyReplyBy || now < this.keysPlayingUntil || this.endingCall;
  }

  /**
   * What holds a rollover back: work under way on the live session's socket (liveBusy), which a
   * replacement can't take over: a function call id, a back-office response, belongs to one socket.
   * Checking only for a function running, a rollover went ahead between a delegation starting and
   * its function call arriving, and end_call reached the retired socket: the call never hung up.
   * In the session's last minute, only a function running: expiring, it would drop the rest anyway.
   */
  private rollBlocked(now: number): boolean {
    const lastMinute = this.liveEndsAt - now <= (this.liveEndsAt - this.liveStartedAt) * ROLL_ANYWAY_SHARE;
    return this.endingCall || (lastMinute ? this.toolsRunning > 0 : this.liveBusy(now));
  }

  /** Dial the replacement and start its session, seeded with the call so far; its events go to onStandby. */
  private async openStandby(): Promise<void> {
    const s = this.setup;
    if (!s) return;
    const standby: Standby = { ws: null, since: Date.now(), seen: null, frames: [], started: null };
    this.standby = standby;
    this.mark(`voice session ${Math.round((Date.now() - this.liveStartedAt) / 1000)}s old${this.hold.holding() ? ', on hold' : ''}: opening its replacement`);
    let res: Response;
    try {
      res = await this.connectLive();
    } catch (err) {
      if (this.standby === standby) this.dropStandby(`could not open GPT-Live: ${String(err)}`);
      return;
    }
    const ws = res.webSocket;
    if (this.standby !== standby || !ws) {
      if (ws) {
        ws.accept();
        ws.close(1000, 'replacement no longer wanted');
      } else if (this.standby === standby) this.dropStandby(`could not open GPT-Live: ${res.status}`);
      return;
    }
    ws.accept();
    standby.ws = ws;
    this.watchLive(ws);
    // The call as it stands once the socket is up, with what was said or told while it dialed.
    standby.seen = { at: Date.now(), lines: this.transcript.length, chars: this.transcript.at(-1)?.text.length ?? 0, holding: this.hold.holding() };
    ws.send(JSON.stringify(this.sessionStart(s, this.callSoFar(this.transcript))));
  }

  /** The replacement's own events. Until it takes over, what it says and hands off goes nowhere. */
  private onStandby(raw: string): void {
    const standby = this.standby;
    let ev: LiveEvent;
    try {
      ev = JSON.parse(raw) as LiveEvent;
    } catch {
      this.count('standby unreadable', raw.length);
      return;
    }
    this.count(kind('standby', ev.type), raw.length);
    if (!standby) return;
    if (ev.type === 'session.started') {
      const session = (ev as { session: { id: string; expires_at?: number } }).session;
      const at = Date.now();
      standby.started = { at, endsAt: this.sessionEndsAt(session, at) };
      this.mark(`replacement voice session ${session.id} started, ${at - standby.since}ms after it was dialed`);
      this.promoteStandby();
    } else if (ev.type === 'error') {
      const e = ev as { error: { code?: string; message: string } };
      console.warn('gpt-live error (replacement session)', this.setup?.callId, e.error.code, e.error.message);
    } else if (ev.type === 'session.closed') {
      this.dropStandby(`it closed (${(ev as { reason: string }).reason})`);
    }
  }

  /**
   * The started replacement takes over: from here only its audio reaches the phone. It hears the
   * line from where its history ended: words transcribed since as quiet context, and as audio only
   * what came after their last transcribed words, for words not yet transcribed. Replaying audio
   * already transcribed had it transcribed again, twice in the call's transcript and to its menu
   * recovery. Unless the call moved on while it started: our caller spoke (words its history
   * lacks), a person did, the hold ended, or work began on the old socket. Then it is dropped and a
   * later look tries again.
   */
  private promoteStandby(): void {
    const standby = this.standby;
    if (!standby?.started || !standby.ws || !standby.seen || this.ended) return;
    const { seen } = standby;
    const now = Date.now();
    const spoke = this.lastSpokeAt.caller >= seen.at || now < this.speechEndsAt || (!this.hold.holding() && this.lastSpokeAt.them >= seen.at);
    if (spoke || (seen.holding && !this.hold.holding()) || this.rollBlocked(now)) return this.dropStandby('the call moved on while it started');
    const old = this.live;
    const age = Math.round((now - this.liveStartedAt) / 1000);
    this.standby = null;
    this.live = standby.ws;
    this.liveReady = true;
    this.liveStartedAt = standby.started.at;
    this.liveEndsAt = standby.started.endsAt;
    // The phone's playback clocks carry over, and so do the hello already set for the call
    // (nudgeScheduled) and a menu's wait for a key's answer (keyReplyBy).
    this.resetSessionState();
    this.rollovers++;
    this.mark(`voice session rolled over (planned) at ${age}s session age`);
    this.inputPace = new InputPace();
    for (const frame of standby.frames) if (frame.at > this.lastSpokeAt.them) this.sendInput(frame.audio);
    const since = this.linesSince(seen);
    if (since) this.sendLive({ type: 'session.thinking.append', delegation_id: null, content: lastTokens(`While you were connecting, the call went on:\n${since}`, 480) });
    if (old) this.retire(old);
  }

  /** What the transcript gained since `seen`: lines added, and the words a line still going then has had since. */
  private linesSince(seen: NonNullable<Standby['seen']>): string {
    return this.transcript
      .slice(Math.max(0, seen.lines - 1))
      .map((l, i) => {
        const text = (i === 0 && seen.lines > 0 ? l.text.slice(seen.chars) : l.text).trim();
        return text ? `${l.role === 'caller' ? 'you' : l.role}: ${text}` : '';
      })
      .filter(Boolean)
      .join('\n');
  }

  /**
   * The voice session ended under a call still going: a new one picks the call up from its
   * history (openLive), with the phone's audio held for it meanwhile as at pickup. A replacement
   * still starting is dropped for it: it was seeded for a moment already gone. One that doesn't
   * start in time on this phone stream ends the call, billed as that session's end was before
   * (openFailed), rather than leave the line silent. A phone stream lost meanwhile is the
   * reattach's to recover (phoneLost), and any session starting clears it (onLive).
   */
  private async rollOver(why: string): Promise<void> {
    const age = Math.round((Date.now() - this.liveStartedAt) / 1000);
    this.dropStandby();
    const live = this.live;
    this.live = null;
    this.liveReady = false;
    this.liveStartedAt = 0;
    this.resumed = true;
    this.pendingAudio = [];
    this.resetSessionState();
    this.rollovers++;
    this.mark(`voice session rolled over (after ${why}) at ${age}s session age`);
    if (live?.readyState === WebSocket.OPEN) live.close(1000, `voice session ended (${why})`);
    const phone = this.phone;
    if (this.replacing) clearTimeout(this.replacing.timer);
    const timer = setTimeout(() => {
      this.replacing = null;
      if (!this.ended && this.phone === phone) void this.shutdown(`the voice session replacing one that ended (${why}) did not start within ${SESSION_START_LIMIT_MS / 1000}s`);
    }, SESSION_START_LIMIT_MS);
    this.replacing = { why, timer };
    // The open that installed the session just ended may still be finishing (openLive's last
    // await): started now, startLive would hand back that open, which opens nothing more.
    await Promise.allSettled([this.liveStarting]);
    await this.startLive();
  }

  private dropStandby(why?: string): void {
    const standby = this.standby;
    if (!standby) return;
    this.standby = null;
    if (why) this.mark(`replacement voice session dropped: ${why}`);
    if (standby.ws) this.retire(standby.ws);
  }

  /**
   * A voice session the call no longer uses: GPT-Live is asked to close it, and its socket kept
   * until it confirms (session.closed), as its docs ask, or RETIRE_MS. Nothing it sends reaches the call.
   */
  private retire(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const close = () => {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'voice session replaced');
    };
    ws.addEventListener('message', (ev) => {
      try {
        if ((JSON.parse(typeof ev.data === 'string' ? ev.data : '') as LiveEvent).type === 'session.closed') close();
      } catch {
        // not an event
      }
    });
    ws.send(JSON.stringify({ type: 'session.close' }));
    setTimeout(close, RETIRE_MS);
  }

  // ---- health

  private mark(step: string): void {
    const since = this.answeredAt ? `+${Date.now() - this.answeredAt}ms after answer` : 'before answer';
    console.log(`call ${this.setup?.callId ?? '?'}: ${step} (${since})`);
  }

  /** One `what` toward this stretch's tally (tally.ts), which is logged once the stretch is over, with the transcript's length then. */
  private count(what: string, bytes = 0): void {
    const line = this.tally.add(what, Date.now(), bytes);
    if (line) this.mark(`${line}; transcript ${this.transcript.length} lines`);
  }

  /**
   * A call must never sit silent on someone's line. If the voice session hasn't started soon
   * after pickup, or nothing has been said in either direction a while later, hang up and mark
   * the call failed (failed calls are not billed).
   */
  /**
   * Once the call is answered and the voice session is live, whichever comes last: if nobody has
   * spoken, have the caller speak. Answering a call, we speak first, right away: whoever rang
   * waits on our hello, and after 9 silent seconds MaxProMow asked "are you…" and hung up.
   * Calling out, the hello is only for a line silent both ways. Our caller often starts talking
   * within 100ms of pickup, to someone whose "Hello?" came before it and was never transcribed: on
   * call_lcr5rgz3e4xsmesm (2026-11-14) they listened, the hello went in 5s into the intro ("...testing
   * their newHi, hello?"), and the caller, told to wait, sat silent through two "Hello?"s and "No,
   * it's not working" until they hung up. Their side making sound nobody has transcribed yet may be
   * them talking, so the hello waits until they have been quiet as long.
   *
   * Background noise is sound nobody transcribes too, and it can hold that wait forever: on
   * call_sc3310ad9o2t4t5a (2026-11-27) a restaurant in Italy picked up with "Pronto", which was never
   * transcribed, then waited through 15s of kitchen clatter whose single knocks never left five
   * quiet seconds (4.96s at most), said "Non si sente nulla" (we can't hear anything) and hung up.
   * Words reach the transcript within a few seconds of being said, so from LATE_HELLO_MS on, sound
   * still untranscribed holds the hello only until a pause in it, as talking would leave.
   */
  private nudgeWhenSilent(): void {
    // Answering with a session opened before pickup, the greeting must wait for the phone stream:
    // spoken before it attaches, it reaches nobody. streamAttached nudges again once it does.
    if (!this.answered || !this.liveReady || this.nudgeScheduled || (this.setup?.answering && !this.phone)) return;
    this.nudgeScheduled = true;
    const live = this.live;
    const answering = Boolean(this.setup?.answering);
    const nudge = (): void => {
      const personOrUnknown = !this.machineState || this.machineState.phase === 'unknown' || this.machineState.phase === 'human';
      if (this.live !== live || !personOrUnknown || this.heardThem || this.ended) return;
      if (answering) return this.sendLive({ type: 'session.instructions.append', delegation_id: null, content: 'You just picked up their call. Answer it now, the way your instructions say.' });
      // Our caller has spoken: its audible audio went to the phone (speechEndsAt, set ahead of its
      // transcript; GPT-Live's nonstop silence never sets it), or its words are in the transcript,
      // which outlives a lost phone stream (detachLive clears speechEndsAt, and the next voice
      // session arms this again).
      if (this.speechEndsAt || this.lastSpokeAt.caller) return;
      const lateAt = Math.max(this.answeredAt + LATE_HELLO_MS, this.themAudibleAt + LATE_HELLO_QUIET_MS);
      const quietAt = Math.min(this.themAudibleAt + SILENT_PICKUP_MS, lateAt);
      if (Date.now() < quietAt) return void setTimeout(nudge, quietAt - Date.now());
      this.mark('nobody has spoken since pickup; saying hello');
      // Commentary, GPT-Live's channel for something to say aloud, as OpenAI's session guide has an
      // app make the model speak first. Thinking would wait for a turn a silent line never starts.
      this.sendLive({ type: 'session.commentary.append', delegation_id: null, content: 'Nobody has spoken since the call connected. Say a short hello now, in the language your instructions say to speak ("Hi, hello?" in English, "Bonjour ?" in French). When they answer, respond normally.' });
    };
    setTimeout(nudge, answering ? 0 : SILENT_PICKUP_MS);
  }

  private startWatchdog(): void {
    setTimeout(() => {
      if (!this.ended && this.framesIn === 0 && this.phone) void this.phoneLost(this.phone, `no audio from the phone ${FIRST_AUDIO_LIMIT_MS / 1000}s after pickup`);
    }, FIRST_AUDIO_LIMIT_MS);
    setTimeout(() => {
      if (!this.ended && !this.liveStartedAt) void this.fail(`voice session did not start within ${SESSION_START_LIMIT_MS / 1000}s of pickup (frames from phone: ${this.framesIn})`);
    }, SESSION_START_LIMIT_MS);
    setTimeout(() => {
      if (!this.ended && this.framesOut === 0 && !this.heardThem) void this.fail(`no audio either way ${SILENCE_LIMIT_MS / 1000}s after pickup (frames from phone: ${this.framesIn}, session started: ${Boolean(this.liveStartedAt)})`);
    }, SILENCE_LIMIT_MS);
  }

  // ---- hand-offs the voice model skipped

  private scheduleHandoffCheck(): void {
    if (this.ended || this.endingCall) return;
    if (this.handoffTimer) clearTimeout(this.handoffTimer);
    const menu = this.menuRecovery.pending();
    // Only new menu input extends its deadline. Caller filler must not delay keypad recovery.
    const due = menu ? this.menuDueAt(menu.snapshot) : this.lastTranscriptAt + HANDOFF_QUIET_MS;
    this.handoffTimer = setTimeout(() => this.checkMissedHandoff(), Math.max(0, due - Date.now()));
  }

  private scheduleUnansweredCheck(wait = UNANSWERED_MS): void {
    if (this.unansweredTimer) clearTimeout(this.unansweredTimer);
    this.unansweredTimer = setTimeout(() => {
      this.unansweredTimer = null;
      this.checkMissedHandoff();
    }, wait + 500);
  }

  /**
   * The voicemail is recording and our caller's message stopped a few words in, or never started,
   * with nothing from their side since (messageStalled): it is told once to say it now, as its hello
   * is (nudgeWhenSilent), and a line that then still hears nothing is hung up, since a recording
   * waits forever. At Duet the caller said "reservation. Hi" into the recording, went quiet as the
   * line played a tone, and sat silent six minutes before saying the rest; the name change it was
   * calling about most likely never reached the restaurant (call_bf30rdobavrt3e0m, Dec 31).
   */
  private restartStalledMessage(): void {
    if (this.stallNudged) {
      this.note('the voicemail was recording and the caller left no message');
      void this.hangup('the voicemail recorded no message').catch((err) => console.warn('hanging up a stalled voicemail failed', this.setup?.callId, String(err)));
      return;
    }
    this.stallNudged = true;
    this.mark('voicemail recording and the message stopped short: telling the caller to say it now');
    this.sendLive({ type: 'session.commentary.append', delegation_id: null, content: stalledMessage(this.voicemailRule()) });
    this.scheduleUnansweredCheck(STALLED_RECHECK_MS);
  }

  // ---- place_call's wait_for_person_seconds

  /**
   * At pickup: the user's wait for a person (SessionSetup.waitForPersonSeconds) is checked when it
   * runs out (checkPersonWait). Not on an instance resumed after a reset, which can't tell who it
   * heard before it.
   */
  private schedulePersonWait(): void {
    const seconds = this.setup?.waitForPersonSeconds;
    if (!seconds || !this.answeredAt || this.personWaitTimer) return;
    this.personWaitTimer = setTimeout(() => this.checkPersonWait(), Math.max(0, this.answeredAt + seconds * 1000 - Date.now()));
  }

  /**
   * The user's wait for a person ran out: hang up unless one has come on, by the transcript
   * (personHeard), by coming back to us from a hold (HoldMeter.personBackAt), or by the user joining
   * or being rung to. A menu, a screener, a recording, music or silence is no person. Hanging up on
   * one is worse than waiting a little longer, so it waits, up to PERSON_WAIT_GRACE_MS, while words
   * just in might be a person picking up, and while our caller is talking or has just asked
   * something (PERSON_REPLY_MS): a towing yard's dispatcher picked up 42s in and was reading back
   * the plate 12s after our caller asked (call_1282njsa7ohuxi8y, Dec 30). Javen's calls to Bangkok
   * hotels said to hang up without a person after 40 to 60 seconds, and each sat silent on a
   * screener's hold until its time limit, 11 to 30 minutes (call_12d7b1req7cqguqs and three more,
   * Dec 30).
   */
  private checkPersonWait(): void {
    this.personWaitTimer = null;
    const seconds = this.setup?.waitForPersonSeconds;
    if (!seconds || this.ended || this.endingCall || this.personSeen) return;
    const phase = this.machineState?.phase;
    const automated = phase === 'voicemail' || phase === 'machine' || phase === 'screening';
    if (this.personHolds() || this.hold.personBackAt() !== null || personHeard(this.transcript, this.answeredAt, automated)) {
      this.personSeen = true;
      this.mark(`a person came on within the ${seconds}s wait for one`);
      return;
    }
    const now = Date.now();
    if (now - (this.answeredAt + seconds * 1000) < PERSON_WAIT_GRACE_MS && (now < this.speechEndsAt + PERSON_REPLY_MS || this.personMayBeTalking(now))) {
      this.personWaitTimer = setTimeout(() => this.checkPersonWait(), PERSON_WAIT_RECHECK_MS);
      return;
    }
    this.note(`no person came on within ${seconds} seconds of pickup, so call4me hung up as asked`);
    void this.hangup(`no person came on within ${seconds}s of pickup (wait_for_person_seconds)`).catch((err) => console.warn('hanging up after the wait for a person failed', this.setup?.callId, String(err)));
  }

  /** Their latest words came in the last PERSON_TALKING_MS and are no phone menu or voicemail prompt: maybe a person picking up. */
  private personMayBeTalking(now: number): boolean {
    let i = this.transcript.length - 1;
    while (i >= 0 && this.transcript[i].role === 'note') i--;
    const last = this.transcript[i];
    return last?.role === 'them' && now - this.lastSpokeAt.them < PERSON_TALKING_MS && !isPhoneMenu(last.text) && !asksForMessage(last.text);
  }

  /** When a menu's choice is due: at its next pause, or right away once it has started over, since a looping greeting never pauses. */
  private menuDueAt(menu: { text: string; at: number }): number {
    return menuStartedOver(menu.text) ? 0 : this.menuQuietAt(menu.at);
  }

  /** When the menu has paused: its transcript settled and the phone's audio quiet, or its transcript long settled. */
  private menuQuietAt(menuInputAt: number): number {
    const paused = Math.max(menuInputAt + MENU_TRANSCRIPT_QUIET_MS, this.themAudibleAt + MENU_AUDIO_QUIET_MS);
    return Math.min(paused, menuInputAt + MENU_TRANSCRIPT_ONLY_MS);
  }

  private checkMissedHandoff(): void {
    this.count('handoff check');
    this.handoffTimer = null;
    if (this.ended || this.endingCall || this.personHolds()) return;
    // A running function still owes the back office its output; GPT-Live rejects a new response until then.
    if (this.toolsRunning || (this.backOfficeBusy && Date.now() - this.lastHandoffAt < BACK_OFFICE_STALE_MS)) return;
    let menu = this.menuRecovery.pending();
    // The recording kept playing after this check was scheduled: wait for its next pause.
    if (menu && this.menuDueAt(menu.snapshot) > Date.now()) return this.scheduleHandoffCheck();
    if (menu && this.forcedMenus >= MAX_MENU_CHECKS) menu = null;
    // A message left on voicemail ends the call even when the caller never says goodbye.
    // Only once the carrier has taken the line for automated: a person can ask us to leave a message too.
    const phase = this.machineState?.phase;
    const automated = phase === 'voicemail' || phase === 'machine' || phase === 'screening' || phase === 'uncertain';
    const quietFor = Date.now() - Math.max(this.lastTranscriptAt, this.speechEndsAt);
    let settlingMessage: number | null = null;
    let voicemail = automated ? voicemailLeft(this.transcript, phase === 'voicemail' ? this.machineState!.occurredAt : null, this.forcedHandoffs) : null;
    // A recording stays silent after the message; a person who picked up answers within seconds
    // (Haileybury Beach Motel's receptionist began "Just give me..." 4s after ours ended).
    if (voicemail && quietFor < VOICEMAIL_QUIET_MS) {
      this.scheduleUnansweredCheck(VOICEMAIL_QUIET_MS - quietFor);
      settlingMessage = voicemail.line.at;
      voicemail = null;
    }
    // After a long silence, flagged or not: a callback request or a message after the greeting's
    // "leave a message" went to voicemail, and a recording that said goodbye is done. The greeting
    // outweighs the carrier's verdict from its first seconds: detection called 516 Ellis's and the
    // Academe's voicemails a live person, and both lines stayed open ~3 minutes after the message.
    // A callback request alone still needs the carrier: a person may be quietly looking something up.
    let unanswered = (phase !== 'human' ? messageUnanswered(this.transcript, this.forcedHandoffs) : null) ?? messageAfterGreeting(this.transcript, this.forcedHandoffs) ?? signedOff(this.transcript, this.forcedHandoffs);
    // Its transcript lands before its audio finishes playing, so a long message is still being
    // spoken when the first check comes: check again once the line has been quiet long enough.
    // After a key nothing has answered in words, the silence is the line's too: what the key
    // started, a person's phone ringing or a queue's music, is never transcribed. Balthazar's
    // closed line said "...for tonight, please press seven for assistance. Otherwise, please call
    // back during our office hours"; 7 rang the reservationists, and that "call back" was taken
    // for their goodbye 45s later, hanging up on the eighth ring (2026-11-14).
    const lineQuietFor = this.menuRecovery.keyUnanswered() ? Math.min(quietFor, Date.now() - this.themAudibleAt) : quietFor;
    if (unanswered && lineQuietFor < UNANSWERED_MS) {
      if (!this.unansweredTimer) this.scheduleUnansweredCheck(UNANSWERED_MS - lineQuietFor);
      unanswered = null;
    }
    // A recording that asked for a message and went quiet is recording it, beep or not, after a
    // call screener too ("I'm sorry, this person is not available. If you would like to leave an
    // additional message, please reply after the tone"). Its audio has to be quiet as well: a
    // greeting's next sentence, or a queue's music, can still be playing before its transcript lands.
    // On a line taken for voicemail too: a greeting that plays again after our message never recorded it.
    // And on a line taken for a person, when the request was told rather than asked and both sides
    // have been quiet longer: detection called a dental office's voicemail a person 4.6s in, its
    // "wait for the tone" never got a tone, and our caller sat silent 2 minutes until the time limit
    // cut its message off (call_rwrnpetigqksrikm).
    let greeting = automated ? greetingWaiting(this.transcript, this.forcedHandoffs) : greetingWaitingUnflagged(this.transcript, this.forcedHandoffs);
    const greetingQuietFor = Math.min(quietFor, Date.now() - this.themAudibleAt);
    const greetingQuietMs = automated ? GREETING_QUIET_MS : PERSON_GREETING_QUIET_MS;
    if (greeting && greetingQuietFor < greetingQuietMs) {
      this.scheduleUnansweredCheck(greetingQuietMs - greetingQuietFor);
      greeting = null;
    }
    // A voicemail message ends with a promise or a goodbye ("If you could call me back... Thanks so
    // much. Bye."). Taken for an unkept promise while the voicemail check waited out its quiet, it was
    // marked handled, so that check never matched it again, and the line sat open 7 minutes after the
    // message until the time limit (call_qsucw4yvaz1j82ra, 2026-11-16). It stays the voicemail
    // check's; on a line taken for a person, there is no such check and the promise is handed off.
    let promise = this.forcedHandoffs.size < MAX_FORCED_HANDOFFS ? missedHandoff(this.transcript, this.lastHandoffAt, this.forcedHandoffs) : null;
    if (promise && promise.line.at === settlingMessage) promise = null;
    if (promise && this.hold.holding() && saidIntoHold(this.transcript, promise)) promise = null;
    // The caller's transcript lands ahead of its audio, so its line may still be being said: judged
    // 1.5s after "One sec. Sorry, Sam can't" landed, half a sentence rang in a patient the task said
    // not to bring on (call_jhxh2ohnntx04d22). A promise waits until the caller has been quiet as long.
    const callerDoneAt = Math.max(this.lastTranscriptAt, this.speechEndsAt) + HANDOFF_QUIET_MS;
    if (promise && !(menu ?? voicemail ?? unanswered ?? greeting) && callerDoneAt > Date.now()) {
      if (this.handoffTimer) clearTimeout(this.handoffTimer);
      this.handoffTimer = setTimeout(() => this.checkMissedHandoff(), callerDoneAt - Date.now());
      return;
    }
    const miss = menu ?? voicemail ?? unanswered ?? greeting ?? promise;
    if (!miss) {
      if (phase === 'voicemail' && quietFor >= UNANSWERED_MS && messageStalled(this.transcript, this.machineState!.occurredAt)) return this.restartStalledMessage();
      this.checkConnectCondition();
      return;
    }
    if (menu) {
      this.menuRecovery.checked(menu.snapshot);
      this.forcedMenus++;
      this.choosingKey = true;
    } else this.forcedHandoffs.add(miss.line.at);
    this.backOfficeBusy = true;
    this.lastHandoffAt = Date.now();
    this.mark(`no hand-off after ${miss.reason === 'promise' ? 'a spoken promise' : miss.reason === 'voicemail_left' ? 'a voicemail message' : miss.reason === 'greeting_waiting' ? 'a voicemail greeting with no beep' : miss.reason === 'signed_off' ? 'their goodbye' : 'a phone menu'}; starting the back office`);
    this.sendLive({ type: 'response.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: forcedHandoffMessage(miss, this.transcript, this.menuRecovery.history(), Boolean(this.setup?.taskLookup), this.setup?.noVoicemailNumber) }] } });
    this.sendLive({ type: 'response.create' });
  }

  /** A chunk of the caller's audio, onto the line. */
  private play(payload: string): void {
    if (this.framesOut++ === 0) this.mark('first caller audio');
    this.sendPhone({ event: 'media', media: { payload } });
    const now = Date.now();
    // Audio deltas carry no timing, so how long they play comes from their length.
    const ms = pcmuMs(payload);
    const audible = pcmuAudible(payload);
    if (audible) this.count('to phone audible');
    const late = this.playout.sent(now, ms, audible, this.playbackEndsAt);
    if (late) this.mark(`caller audio ran dry ${late.gaps} times (${late.gapMs}ms of speech lost): ${late.receivedMs}ms of audio arrived in ${late.wallMs}ms, longest wait between phone frames ${late.longestPhoneGapMs}ms`);
    this.playbackEndsAt = Math.max(this.playbackEndsAt, now) + ms;
    if (audible) this.speechEndsAt = this.playbackEndsAt;
  }

  /** What the filler gate let through, onto the line and into the transcript, and what it kept off a `line`. */
  private gated(out: GateOut, line: Line): void {
    for (const payload of out.play) this.play(payload);
    if (out.words) this.appendTranscript('caller', out.words);
    // Its words stay out of the logs, as the transcript's do.
    if (out.dropped) this.mark(narratesHangUp(out.dropped) ? `kept the caller's spoken hang-up off ${HEARD_BY[line]}` : `kept ${out.dropped.trim().split(/\s+/).length} filler word(s) off ${HEARD_BY[line]}`);
  }

  /** Who hears the caller now (filler-gate.ts hearing): them still talking, an automated line (holdsFiller), or a person waiting on the caller. */
  private hearer(): Line {
    return hearing(this.holdsFiller(), Date.now() - this.themAudibleAt);
  }

  /**
   * Whether the caller's filler is kept off the line (filler-gate.ts). On an automated line: the
   * carrier heard an automated greeting (until it hears a person), or a menu has offered keys since
   * a person last spoke. A person reached through a menu stays behind the gate, which holds back only
   * sounds and "okay" once they stop talking, and listening words too while they talk (hearing).
   * And over any greeting before the caller's first word, a person's or a recording's: Kate's
   * "mm-hmm" went over GE's a second before the carrier knew it was automated (call_67h6k5zknkes4ha6).
   */
  private holdsFiller(): boolean {
    const phase = this.machineState?.phase ?? 'unknown';
    if (phase === 'machine' || phase === 'voicemail' || phase === 'uncertain' || phase === 'screening') return true;
    return (phase === 'unknown' && !this.lastSpokeAt.caller) || this.menuRecovery.heardMenu();
  }

  /**
   * A keypad menu waiting on its choice hears only the keypad. Many also take spoken answers
   * ("say existing policy, or press 1"), so a "hmm" from the voice model is taken as the caller's
   * answer and rejected before the back office's key arrives (Liberty Mutual hung up after two).
   * The voice model makes those sounds despite its prompt, so they are kept off the line here.
   */
  private menuHoldsCaller(): boolean {
    if (this.forcedMenus >= MAX_MENU_CHECKS) return false;
    return this.choosingKey || Date.now() < this.keyReplyBy || this.menuRecovery.awaitingKey();
  }

  /** Nothing the caller says reaches the line: a menu waits on a key, or it reached a voicemail it may not leave a message on. */
  private offLine(): boolean {
    return this.atForbiddenVoicemail || this.menuHoldsCaller();
  }

  /** The task's rule as far as it's known: one that mentions voicemail and isn't read yet leaves the caller to judge. */
  private voicemailRule(): VoicemailRule {
    return { mayLeave: !this.setup?.voicemailRule || this.setup.noVoicemail === false, noNumber: Boolean(this.setup?.noVoicemailNumber) };
  }

  /** Whether the task forbids leaving a voicemail, or a number on one, known well before a greeting ends. Unread, the voice model's own instructions are left to keep it. */
  private async readVoicemailRule(task: string): Promise<void> {
    try {
      const rules = await readVoicemailRules(this.env, task);
      const s = await this.load();
      if (!s || this.ended) return;
      s.noVoicemail = rules.noMessage;
      s.noVoicemailNumber = rules.noNumber;
      await this.ctx.storage.put('setup', s);
      this.mark(`the task ${rules.noMessage ? 'forbids leaving a voicemail' : rules.noNumber ? 'allows a voicemail with no number' : 'allows leaving a voicemail'}`);
      this.keepToVoicemailRule();
    } catch (err) {
      console.warn('voicemail rule not read', this.setup?.callId, String(err));
    }
  }

  /**
   * A greeting asked for a message on a call that may leave none: the caller is kept off the line
   * and the call hangs up once the greeting has gone quiet. Anything after the request that isn't a
   * voicemail's (someone picking up, a question like "Hello?", "stay on the line", a menu) puts the
   * caller back on (greetingWaitingUnflagged), and so does a person the carrier hears.
   */
  private keepToVoicemailRule(): void {
    if (this.forbiddenTimer) clearTimeout(this.forbiddenTimer);
    this.forbiddenTimer = null;
    const phase = this.machineState?.phase;
    const automated = phase === 'voicemail' || phase === 'machine' || phase === 'screening' || phase === 'uncertain';
    const was = this.atForbiddenVoicemail;
    this.atForbiddenVoicemail = Boolean(this.setup?.noVoicemail) && !this.ended && !this.endingCall && !this.personHolds() && automated && !this.menuRecovery.awaitingKey() && !this.screenerAsked() && greetingWaitingUnflagged(this.transcript, NONE_FORCED) !== null;
    if (!this.atForbiddenVoicemail) return;
    if (!was) this.mark('a voicemail greeting, and the task forbids leaving a message: the caller is off the line');
    // A noisy line is never quiet: no words for a while counts too.
    const quietAt = Math.min(Math.max(this.lastSpokeAt.them, this.themAudibleAt) + FORBIDDEN_VOICEMAIL_QUIET_MS, this.lastSpokeAt.them + FORBIDDEN_VOICEMAIL_NOISY_MS);
    if (Date.now() < quietAt) {
      this.forbiddenTimer = setTimeout(() => this.keepToVoicemailRule(), quietAt - Date.now() + 50);
      return;
    }
    this.endingCall = true;
    this.note('reached voicemail, and the task says not to leave a message');
    void this.hangup('reached voicemail, and the task says not to leave a message').catch((err) => console.warn('hanging up at a voicemail failed', this.setup?.callId, String(err)));
  }

  // ---- patching the person in (and handing back)

  private checkConnectCondition(): void {
    const person = this.setup?.person;
    const last = this.transcript[this.transcript.length - 1];
    if (!person?.connectWhen || this.personRung || last?.role !== 'them' || this.connectChecked.has(last.at)) return;
    this.connectChecked.add(last.at);
    this.backOfficeBusy = true;
    this.lastHandoffAt = Date.now();
    this.sendLive({ type: 'response.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: connectCheckMessage(person.connectWhen, person.name, this.transcript) }] } });
    this.sendLive({ type: 'response.create' });
  }

  /**
   * Whether an event from the person's phone came from the leg they're on (or being rung on). An
   * event that names no leg is taken as theirs: the site and this worker deploy separately, and a
   * site still on the version before legs were named sends none.
   */
  private theirLeg(leg?: string): boolean {
    return !leg || leg === this.personLeg;
  }

  /** Whether the caller holds back for the person: ringing them to join, or they're on the call. Listening doesn't count. */
  private personHolds(): boolean {
    return callerHoldsFor({ ringing: !!this.personLeg, on: this.personOn, mode: this.personMode });
  }

  /**
   * Ring the person's phone. To join, they're on the call once they answer; to listen, they hear
   * the call until they hang up, and can press 1 anytime to join. Returns what happened.
   */
  private async connectPerson(phoneOverride?: string, mode: PersonMode = 'join'): Promise<string> {
    const s = await this.load();
    if (!s?.person || !s.controlId || this.ended) return 'the call is not live';
    if (this.personLeg) {
      if (this.personOn) return `${s.person.name} is already on the call`;
      return this.personMode === 'listen' ? listeningMessage(s.person.name) : `already ringing ${s.person.name}`;
    }
    if (this.dialingPerson) return `already ringing ${s.person.name}`;
    const phone = phoneOverride || s.person.phone;
    if (!phone) return `no phone number for ${s.person.name}; save one with call4me_save_profile or pass phone`;
    // Their leg can last as long as the call can: holds extend its limit up to Telnyx's ceiling.
    const remaining = Math.max(60, LIMITS.maxMinutes * 60 - Math.round((Date.now() - (this.answeredAt || Date.now())) / 1000));
    // Claimed before the request goes out, so nothing can ring a second leg while it's in flight.
    this.dialingPerson = true;
    try {
      this.personLeg = await telnyx(this.env).dialPerson({ to: phone, from: s.person.from, webhookUrl: s.person.webhookUrl, callId: s.callId, superviseControlId: s.controlId, timeLimitSecs: remaining });
    } catch (err) {
      console.warn('connect person failed', s.callId, String(err));
      this.note(`couldn't ring ${s.person.name}`);
      return `couldn't ring ${s.person.name}: ${String(err).slice(0, 200)}`;
    } finally {
      this.dialingPerson = false;
    }
    this.personRung = true;
    this.personMode = mode;
    if (mode === 'listen') {
      this.note(`ringing ${s.person.name} to listen in`);
      return `ringing ${s.person.name} to listen in; nobody on the call hears them until they press 1 to join`;
    }
    this.note(`ringing ${s.person.name} to join the call`);
    this.ringingAt = Date.now();
    this.sendLive({ type: 'session.commentary.append', delegation_id: null, content: ringingMessage(s.person.name) });
    return `ringing ${s.person.name}; they're on the call as soon as they pick up`;
  }

  /** Their phone answered: ringing to join, they're put on the call once the caller has said who's joining; to listen, they listen in. */
  private async personAnswered(): Promise<void> {
    if (!this.personLeg || this.ended) return;
    if (this.personMode === 'join') return this.joinWhenBriefed(this.personLeg, Date.now());
    this.note(`${this.setup?.person?.name ?? 'the person'} is listening in`);
  }

  /**
   * They picked up a ring to join and hear the call, listen-only, until the caller has finished
   * telling the other side who they are: joining clears whatever the caller still has to say
   * (person.ts joinDelay). Pressing 1 meanwhile puts them on at once (personKey).
   */
  private async joinWhenBriefed(leg: string, answeredAt: number): Promise<void> {
    this.count('join check');
    if (this.personLeg !== leg || this.personOn || this.ended) return;
    const now = Date.now();
    const spokeSinceRing = this.transcript.some((l) => l.role === 'caller' && l.at > this.ringingAt);
    const wait = joinDelay({ now, ringingAt: this.ringingAt, answeredAt, speechEndsAt: this.speechEndsAt, spokeSinceRing });
    if (wait > 0) {
      setTimeout(() => void this.joinWhenBriefed(leg, answeredAt), Math.min(wait, JOIN_CHECK_MS));
      return;
    }
    // Logs carry no names: a zero-data-retention call keeps none.
    if (now > answeredAt) this.mark(`put the person on ${now - answeredAt}ms after they picked up (the caller ${spokeSinceRing ? 'spoke' : 'said nothing'} after the ring)`);
    await this.personJoin();
  }

  /**
   * A key from the person's phone. Listening, 1 puts them on the call; on the call, every key goes
   * to the business in the order pressed (account numbers, SSNs: never logged or stored).
   */
  private async personKey(digit: string): Promise<void> {
    if (!this.personOn) {
      if (digit === '1') await this.personJoin();
      return;
    }
    const s = await this.load();
    if (!s?.controlId || this.ended) return;
    const controlId = s.controlId;
    this.keysOut = this.keysOut.then(() => this.pressKeys(s, controlId, digit)).catch(() => console.warn('relaying a key failed', s.callId));
    await this.keysOut;
  }

  /** From listening (or just answered, ringing to join) to on the call. */
  private async personJoin(): Promise<void> {
    const s = await this.load();
    if (!this.personLeg || this.personOn || this.ended) return;
    const leg = this.personLeg;
    try {
      await telnyx(this.env).switchSupervisorRole(leg, 'barge');
    } catch (err) {
      console.warn('switch to barge failed', s?.callId, String(err));
      await telnyx(this.env).hangup(leg).catch((e) => console.warn('person hangup', String(e)));
      return;
    }
    await this.personJoined();
  }

  /** They're on the call with the business, and the caller goes quiet until they leave (joinedMessage). */
  private async personJoined(): Promise<void> {
    const s = await this.load();
    this.personOn = true;
    // They answer the business now, not the caller: a hold ends on the business talking to them.
    this.hold.userOnLine(true);
    // Anything the caller had queued would play over them.
    this.sendPhone({ event: 'clear' });
    this.playbackEndsAt = Date.now();
    this.note(`${s?.person?.name ?? 'the person'} joined the call`);
    this.sendLive({ type: 'session.instructions.append', delegation_id: null, content: joinedMessage(s?.person?.name ?? 'The person') });
  }

  /**
   * Their leg ended; sip is its SIP hangup code and cause Telnyx's hangup_cause, which together say
   * why a ring to join went unanswered (unreachableNote).
   */
  private personLeft(sip?: string | null, cause?: string | null): void {
    const ended = legEnded(this.personMode, this.personOn);
    this.personOn = false;
    this.hold.userOnLine(false);
    this.personLeg = null;
    this.personMode = 'join';
    if (ended === 'unreachable') this.personUnreachable = true;
    if (this.ended || this.endingCall) return;
    const name = this.setup?.person?.name ?? 'the person';
    // A listener was never on the call, so there's nothing to tell the caller.
    if (ended === 'stopped-listening') {
      this.note(`${name} stopped listening`);
      return;
    }
    this.note(ended === 'left' ? `${name} left the call` : unreachableNote(name, this.setup?.person?.from, sip, cause));
    this.sendLive({ type: 'session.instructions.append', delegation_id: null, content: ended === 'left' ? leftMessage(name) : unreachableMessage(name) });
  }

  /** call4me_hang_up: the user ends the call from their agent. */
  /**
   * The user ended the call, from their agent (call4me_hang_up, the REST API) or from a call page on
   * the website. Until Dec 31, 2026 both read as their agent's, the website's hang up button new then.
   */
  private async hangUpForUser(from: HangUpFrom): Promise<string> {
    const s = await this.load();
    if (!s?.controlId || this.ended) return 'the call is not live';
    this.note('the call was ended by the user');
    await this.hangup(from === 'site' ? 'the user hung up from the website' : 'the user hung up from their agent (call4me_hang_up)');
    return 'hung up';
  }

  /** Serialize detector updates only; storage never blocks audio forwarding. */
  private machineDetected(event: MachineEvent, occurredAt?: string): Promise<void> {
    return this.queueMachineUpdate(async () => {
      if (this.ended || this.endingCall) return;
      if (event === 'greeting_ended' && this.menuRecovery.toneAfterKey()) {
        this.mark('answering machine detection: a beep right after our key, from the menu putting us through; not a voicemail');
        return;
      }
      const previous = await this.loadMachineState();
      const { state, guidance: detected } = machineTransition(previous, event, occurredAt);
      // Every verdict, guidance or not: a "human" that sets the phase silently turns off the voicemail checks.
      this.mark(`answering machine detection: ${event} (${previous.phase} -> ${state.phase})`);
      // Screening detection also fires on a phone menu's open prompt ("How can we help?"). A line that
      // has offered keypad options is a menu, not a screener waiting for the caller to introduce itself.
      const guidance = detected === 'screening' && this.menuRecovery.heardMenu() ? null : detected;
      if (detected && !guidance) this.mark(`answering machine detection: ${event} on a phone menu, not a screener`);
      if (guidance === 'screening' && !this.screenerAsked()) this.mark(`answering machine detection: ${event}; introducing once a screener asks for it`);
      this.machineState = state;
      if (guidance) this.pendingMachineGuidance = guidance;
      await this.saveMachineState();
      this.keepToVoicemailRule();
      if (this.ended || this.endingCall || this.personHolds()) return;
      if (guidance) {
        const notes: Record<MachineGuidance, string> = {
          machine: MACHINE_NOTE,
          greeting_ended: 'carrier detected a possible voicemail beep',
          late_beep: 'carrier detected a voicemail beep after the message began',
          greeting_timeout: 'carrier greeting detection timed out without a beep',
          screening: SCREENING_NOTE,
          human: 'carrier detected a live person',
        };
        this.note(notes[guidance]);
      }
      await this.sendMachineGuidance();
    });
  }

  private queueMachineUpdate(operation: () => Promise<void>): Promise<void> {
    const update = this.machineUpdates.then(operation);
    this.machineUpdates = update.catch(() => {}); // This request reports errors; later events can still proceed.
    return update;
  }

  private async loadMachineState(): Promise<MachineState> {
    if (!this.machineState) {
      const stored = await this.ctx.storage.get<{ state: MachineState; pending: MachineGuidance | null }>('machineDetection');
      this.machineState = stored?.state ?? INITIAL_MACHINE_STATE;
      this.pendingMachineGuidance = stored?.pending ?? null;
    }
    return this.machineState;
  }

  private saveMachineState(): Promise<void> {
    return this.ctx.storage.put('machineDetection', { state: this.machineState, pending: this.pendingMachineGuidance });
  }

  private async sendMachineGuidance(): Promise<void> {
    this.count('machine guidance');
    await this.loadMachineState();
    if (this.pendingMachineGuidance === 'screening' && this.menuRecovery.heardMenu()) {
      this.mark('screening detection was a phone menu; no introduction');
      this.pendingMachineGuidance = null;
      await this.saveMachineState();
      return;
    }
    if (this.pendingMachineGuidance === 'screening' && answeredAfterScreener(this.transcript)) {
      this.mark('a person answered after the screener; no introduction');
      this.pendingMachineGuidance = null;
      await this.saveMachineState();
      return;
    }
    // After a voicemail's greeting ("...is not available"), with no screener question, screening
    // detection was the beep, once the greeting has stopped talking: the recording has started, and it
    // gives up after a few seconds of quiet. On a noisy line, no words for a while counts as stopped.
    if (this.pendingMachineGuidance === 'screening' && !this.screenerAsked() && this.transcript.some((l) => l.role === 'note' && l.text === MACHINE_NOTE) && voicemailGreeting(this.transcript)) {
      if (this.ended || this.endingCall) return;
      this.screenerWaitSince ||= Date.now();
      const due = Math.min(
        Math.max(this.screenerWaitSince, this.themAudibleAt) + ASSUMED_BEEP_QUIET_MS,
        Math.max(this.screenerWaitSince, this.lastTranscriptAt) + SCREENER_QUIET_MS,
      );
      if (Date.now() < due) {
        setTimeout(() => void this.sendMachineGuidance(), due - Date.now() + 100);
        return;
      }
      this.mark('screening detection came after a voicemail greeting, quiet since; taking it for the beep');
      this.pendingMachineGuidance = 'greeting_ended';
      this.machineState = { ...this.machineState!, phase: 'voicemail', beepAssumed: true };
      await this.saveMachineState();
    }
    // A screener whose question we don't recognize still waits on us: once the line has been quiet
    // for a while after it, introduce anyway rather than sit silent until the time limit (Tom's call
    // to Google Call Assist waited 10 minutes).
    if (this.pendingMachineGuidance === 'screening' && !this.screenerAsked()) {
      if (this.ended || this.endingCall) return;
      // A line on hold is a queue the carrier took for a screener: its music or "please hold for the
      // next available agent" recording isn't waiting on us, and an introduction would go into it
      // (call_spjnxpajgvylj78l, Dec 15, and 42 more that week). The person who picks up is answered
      // as usual; a screener that asks who's calling is answered by its question.
      if (this.hold.holding()) {
        this.mark('screening detection came during a hold; no introduction');
        this.pendingMachineGuidance = null;
        await this.saveMachineState();
        return;
      }
      // Quiet counts from the screener's last words. One we never heard is waited on until its line
      // goes quiet, and at most UNHEARD_SCREENER_MS from when we started waiting.
      this.screenerWaitSince ||= Date.now();
      const spokeAt = this.lastTranscriptAt;
      const unheardQuietAt = Math.max(this.screenerWaitSince, this.themAudibleAt) + UNHEARD_SCREENER_QUIET_MS;
      const due = spokeAt ? Math.max(spokeAt, this.speechEndsAt) + SCREENER_QUIET_MS : Math.min(unheardQuietAt, this.screenerWaitSince + UNHEARD_SCREENER_MS);
      if (Date.now() < due) {
        setTimeout(() => void this.sendMachineGuidance(), due - Date.now() + 100);
        return;
      }
      this.mark('screener went quiet without a recognized question; introducing anyway');
    }
    if (!this.liveReady || this.live?.readyState !== WebSocket.OPEN || this.ended || this.endingCall || this.personHolds() || !this.pendingMachineGuidance) return;
    this.sendLive({ type: 'session.commentary.append', delegation_id: null, content: machineGuidance(this.pendingMachineGuidance, this.voicemailRule()) });
    this.pendingMachineGuidance = null;
    await this.saveMachineState();
  }

  /** Whether the other side's latest words ask for the caller's name or reason, as a call screener does. */
  private screenerAsked(): boolean {
    return screenerAskedRecently(this.transcript, Date.now());
  }

  private note(text: string): void {
    this.transcript.push({ role: 'note', text, at: Date.now() });
    if (!this.flushTimer) this.flushTimer = setTimeout(() => void this.flushTranscript(), TRANSCRIPT_FLUSH_MS);
  }

  // ---- back-office functions

  private async runTool(item: { call_id: string; name: string; arguments: string }): Promise<void> {
    this.count(kind('tool', item.name));
    const live = this.live;
    const s = await this.load();
    if (!s || this.live !== live || this.ended) return;
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(item.arguments || '{}') as Record<string, unknown>;
    } catch {
      // leave empty; each tool validates what it needs
    }
    let output: string;
    // The caller waits silently while the person is on: no keys over them, and it never hangs up on them.
    if (this.personOn && item.name !== 'ask_user') {
      const output = `${s.person?.name ?? 'The person'} is on the call, so do nothing until they hand it back to you.`;
      this.sendLive({ type: 'response.item.create', item: { type: 'function_call_output', call_id: item.call_id, output } });
      return;
    }
    switch (item.name) {
      case 'connect_person':
        // call4me_connect_me (the user asking) can still ring them; the caller can't keep retrying.
        output = this.personUnreachable ? alreadyUnreachable(s.person?.name ?? 'the person') : await this.connectPerson();
        break;
      case 'end_call':
        output = await this.endCall(s, args);
        break;
      case 'ask_user':
        output = await this.askUser(s, String(args.question ?? '').slice(0, 1000));
        break;
      case 'open_task':
        output = await this.openTask(s, Number(args.task));
        break;
      case 'press_digits': {
        const digits = String(args.digits ?? '').replace(/[^0-9*#wW]/g, '').slice(0, 32);
        output = 'no valid digits';
        if (digits && !s.controlId) output = 'no phone connection; keypad input was not submitted';
        // A second press before the other side says anything lands in whatever menu comes next.
        else if (digits && this.menuRecovery.repeats(digits)) output = `${digits} was already submitted and nothing new has been heard since; do not press it again, wait for the next prompt`;
        else if (digits && s.controlId) {
          if (this.menuRecovery.keyNotHeard(digits)) {
            this.keysSwapped = !this.keysSwapped;
            void this.ctx.storage.put('keysSwapped', this.keysSwapped);
            this.mark(`the menu played again and gets ${digits}: keys go as ${this.keysAsTones(s) ? 'tones in our audio' : 'Telnyx key events'} now`);
          }
          const snapshot = this.menuRecovery.snapshot();
          await this.pressKeys(s, s.controlId, digits);
          // Without it the recap told a customer no key was pressed, when nobody had answered at the desk
          // it reached (call_rg0o4vt369x806t9). More than a menu choice may be an account number or PIN.
          this.note(digits.length > 2 ? `the caller keyed in ${digits.length} digits` : `the caller pressed ${digits}`);
          if (s.keyBeep && !this.keysAsTones(s)) this.playInCall(beepFrames(), `played the key beep for ${digits}`);
          this.menuRecovery.submitted(digits, snapshot, Date.now());
          // A session taking over after a reset is told which keys went in (callSoFar), not that none did.
          void this.ctx.storage.put('keys', this.menuRecovery.pressed());
          this.keySentAt = Date.now();
          this.keyReplyBy = this.keySentAt + KEY_REPLY_HOLD_MS;
          output = `keypad submitted: ${digits}; wait for the next prompt to confirm it worked`;
        }
        break;
      }
      default:
        output = `unknown tool ${item.name}`;
    }
    // A pending ask_user or carrier request can finish after its model socket was replaced.
    // The action is still recorded, but its old function call ID belongs only to that socket.
    if (this.live !== live || this.ended) return;
    this.sendLive({ type: 'response.item.create', item: { type: 'function_call_output', call_id: item.call_id, output } });
    // An end_call that didn't hang up (updateUnsaid) gets the caller talking again, like any other result.
    if (item.name !== 'end_call' || !this.endingCall) {
      // The tool result starts another backend response. Recovery must wait for it too.
      this.backOfficeBusy = true;
      this.lastHandoffAt = Date.now();
      this.sendLive({ type: 'response.create' });
    }
  }

  /**
   * Bring the caller one of the open tasks its back office knew by name only (taskLookup), the one
   * whoever called turned out to be about: it joins the line's instructions in full, stays in them
   * for any session that takes the call over, and its numbers are checked as the caller reads them.
   * Only a task offered to this call, of its own account, with its content still kept.
   */
  private async openTask(s: Stored, n: number): Promise<string> {
    const lookup = s.taskLookup;
    const id = lookup && Number.isInteger(n) ? lookup.ids[n - lookup.first] : undefined;
    if (!lookup || !id) return `there is no task ${Number.isInteger(n) ? `${n} ` : ''}to bring up; take a message instead`;
    if (lookup.opened?.includes(id)) return `task ${n} is already with the assistant`;
    const row = await callStore(this.env.DB).offeredTask(s.callId, id);
    // A call without zero data retention is never offered one placed with it (answerInbound); a row changed since isn't brought up either.
    if (!row || (row.zdr === 1 && !s.zdr)) return `task ${n} is no longer available; take a message instead`;
    const task = openTaskOf(row, '');
    const block = taskBlock(task, n - 1);
    const numbers = numbersToRead([task.goal, task.facts, task.flexibility, ...task.updates], []);
    s.instructions = `${s.instructions}\n\n${block}`;
    s.backOffice = `${s.backOffice}\nBrought up on this call: ${backOfficeTaskLine(task, n)}`;
    s.numbers = [...(s.numbers ?? []), ...numbers];
    lookup.opened = [...(lookup.opened ?? []), id];
    this.numberGuard.learn(numbers);
    await this.ctx.storage.put('setup', s);
    this.sendLive({ type: 'session.instructions.append', delegation_id: null, content: taskBroughtUp(block) });
    return `task ${n}'s details are with the assistant now; it finishes the task with the caller`;
  }

  /** Whether keys go as tones in our own audio, not as Telnyx's RFC 2833 events (keysSwapped flips the call's default). */
  private keysAsTones(s: Stored): boolean {
    return Boolean(s.inbandKeys) !== this.keysSwapped;
  }

  /**
   * Press keys on the other side's phone menu: RFC 2833 events through Telnyx for +1 numbers,
   * tones in our own audio elsewhere, each until a menu didn't hear them (keysSwapped). Only one of
   * the two at a time, so no menu hears a key twice.
   * Any of the caller's speech still queued at Telnyx is cleared first so it doesn't mask the tones.
   */
  private async pressKeys(s: Stored, controlId: string, digits: string): Promise<void> {
    if (!this.keysAsTones(s)) return telnyx(this.env).sendDtmf(controlId, digits);
    this.playInCall(dtmfFrames(digits), `played keypad tones ${digits}`);
  }

  /** Play generated audio (keypad tones, the key beep) in place of any of the caller's speech still queued. */
  private playInCall(frames: string[], note: string): void {
    this.sendPhone({ event: 'clear' });
    for (const payload of frames) this.sendPhone({ event: 'media', media: { payload } });
    this.playbackEndsAt = Date.now() + frames.length * FRAME_MS;
    this.keysPlayingUntil = this.playbackEndsAt;
    this.mark(note);
  }

  private async endCall(s: Stored, args: Record<string, unknown>): Promise<string> {
    if (this.endingCall) return 'already hanging up';
    const unsaid = args.do_not_call === true ? null : this.updateUnsaid(s);
    if (unsaid) return unsaid;
    this.endingCall = true;
    if (args.do_not_call === true) {
      const db = callStore(this.env.DB);
      const row = await db.byId(s.callId);
      if (row) await db.block(row.to_number, `asked not to be called (${s.callId})`);
    }
    // Let the goodbye finish, then hang up. The hangup webhook bills and writes the recap. Someone
    // who asked not to be called again is hung up on whatever comes in meanwhile.
    const wait = Math.max(0, this.playbackEndsAt - Date.now()) + HANGUP_GRACE_MS;
    const timer = setTimeout(() => {
      this.endCallTimer = null;
      void this.hangup('the caller finished and said goodbye (end_call)');
    }, wait);
    this.endCallTimer = args.do_not_call === true ? null : timer;
    return 'hanging up';
  }

  private async askUser(s: Stored, question: string): Promise<string> {
    if (!question) return 'no question given';
    const db = callStore(this.env.DB);
    const qid = await db.ask(s.callId, question);
    if (this.ended) return 'the call has ended';
    if (s.unattended || this.unanswered !== null) return this.questionUnanswered(question);
    this.holding = { question, lines: 0 };
    this.scheduleHoldingLine();
    const answer = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), QUESTION_WAIT_MS);
      this.waiting.set(qid, (a) => {
        clearTimeout(timer);
        resolve(a);
      });
    });
    this.waiting.delete(qid);
    if (!this.waiting.size) {
      this.holding = null;
      if (this.holdingTimer) clearTimeout(this.holdingTimer);
      this.holdingTimer = null;
    }
    if (this.ended) return 'the call has ended';
    return answer === null
      ? this.questionUnanswered(question)
      : `Answer: ${answer} (the caller has already been given it to say)`;
  }

  /**
   * The voice must hear the outcome too: back-office tool results are not spoken automatically. It
   * goes to whichever voice session is up now, not only the one that asked: a new phone stream
   * replaces that session, and The Coronet's replacement, never told, said "still waiting on Nick"
   * to a leasing bot for 17 minutes. A session opened later has it in its instructions (openLive).
   */
  private questionUnanswered(question: string): string {
    this.unanswered = question;
    if (!this.ended && !this.personOn) this.sendLive({ type: 'session.commentary.append', delegation_id: null, content: noAnswer(question) });
    return 'No answer is available. The caller has been told to acknowledge the missing detail and proceed using known facts or an alternative lookup. Do not ask the same question again or wait again. A later answer still reaches the caller. Write nothing unless another tool is needed.';
  }

  /**
   * The person answered an ask_user question. The back office only hears it as a function result,
   * and only while ask_user is still waiting (a one-time code answered at 65s was dropped while the
   * caller kept saying "I don't see it yet"). So the answer goes to the voice model itself as
   * commentary, GPT-Live's channel for information the model should speak aloud, whenever it lands.
   */
  private answerCameIn(id: string, question: string, answer: string, corrected = false): void {
    if (this.ended) return;
    this.unanswered = null;
    // A correction replaces the earlier answer, so a session that takes the call over hears only the new one.
    const earlier = corrected ? this.answers.find((a) => a.id === id)?.answer : undefined;
    this.answers = [...this.answers.filter((a) => a.id !== id), { id, question, answer }];
    // With the person on, it's said once they hand the call back: nothing the caller says reaches the line meanwhile.
    const when = this.personOn ? `${this.setup?.person?.name ?? 'The person'} is on the call, so say it once they hand the call back to you.` : 'Say it to them now.';
    const content = corrected
      ? `The answer for "${question.slice(0, 300)}" was corrected: ${answer}. Use it instead of the earlier answer${earlier ? ` (${earlier.slice(0, 300)})` : ''}. ${when}`
      : `The answer came back for "${question.slice(0, 300)}": ${answer}. ${when}`;
    this.sendLive({ type: 'session.commentary.append', delegation_id: null, content });
    this.waiting.get(id)?.(answer);
  }

  /**
   * Something new from the user while the call is up (call4me_steer_call): a detail, a change of
   * plan, one more thing to ask, sent whenever they think of it rather than only when the caller
   * asks. Like a task the back office brings up (openTask), it joins the call's instructions and
   * the back office's for good, so a session that takes the call over follows it too, and its
   * numbers are checked as the caller reads them. The live session gets it as an instructions
   * append: GPT-Live hands those to the back office's later work as well. A session still opening
   * (ringing, a takeover) starts with it.
   */
  private async steer(message: string): Promise<{ sent: boolean; message: string }> {
    const s = await this.load();
    if (this.ended) return { sent: false, message: 'the call has ended' };
    if (!s) return { sent: false, message: 'the call has not started yet; try again in a few seconds' };
    if ((s.steered ?? 0) >= MAX_STEERS) return { sent: false, message: `this call already has ${MAX_STEERS} updates, the most one call takes; to change more, hang up and place a new call with the full brief` };
    const owner = s.person?.name ?? 'the person you work for';
    const line = steerLine(owner, message);
    const numbers = numbersToRead([message], []);
    s.instructions = `${s.instructions}\n\n${line}`;
    s.backOffice = `${s.backOffice}\n${steerBackOfficeLine(owner, message)}`;
    s.numbers = [...(s.numbers ?? []), ...numbers];
    s.steered = (s.steered ?? 0) + 1;
    // Read with the task's own rule, which the update may lift, tighten or leave alone.
    if (s.voicemailRule || voicemailRuleText(message)) {
      s.voicemailRule = [s.voicemailRule, `Update sent during the call, over anything earlier it contradicts: ${message}`].filter(Boolean).join('\n\n');
      void this.readVoicemailRule(s.voicemailRule);
    }
    this.numberGuard.learn(numbers);
    await this.ctx.storage.put('setup', s);
    this.note(`${owner} sent the caller an update: ${message}`);
    // With the person on, the caller is silent until they hand the call back: nothing it says reaches the line meanwhile.
    const when = this.personOn ? ` ${owner} is on the call now, so act on it once they hand the call back to you.` : '';
    this.sendLive({ type: 'session.instructions.append', delegation_id: null, content: `${line}${when}` });
    // Settled before the write below, which a goodbye's hang-up or an end_call could otherwise slip past.
    const keptUp = this.keepUpForUpdate(owner);
    if (!keptUp) this.updateAt = Date.now();
    const sentAt = Date.now();
    setTimeout(() => this.actOnUpdate(owner, message, sentAt), HANDOFF_QUIET_MS);
    // Kept on the call's row too, masked as its transcript is, so a callback about its task follows
    // it (call-store.ts openTaskOf): the business calling back about call_te0h1w0cd9m2mv19 was asked
    // to cancel all three cards, never told the user's "send the cards now if possible, cancel only
    // if not" (call_0xo0gobhdkpaoa5k, Dec 29). The call has it already, so a failed write only costs
    // a callback the update, and doesn't refuse it here.
    await callStore(this.env.DB)
      .addUpdate(s.callId, redact(message, s.redact ?? []))
      .catch((err) => console.error('update not kept for a callback', s.callId, String(err)));
    if (keptUp) return { sent: true, message: 'sent; the caller was saying goodbye, so the call stays up for the caller to pass this on before hanging up' };
    return { sent: true, message: this.personOn ? `sent; the caller acts on it once ${owner} hands the call back` : 'sent; the caller follows it from now on' };
  }

  /**
   * An update sent while a phone menu has the caller on hold, when the voice model didn't hand it
   * off: GPT-Live acts only on what it hears, and hold music says nothing. American Airlines
   * offered a callback for 1, the user's "press 1 now" came 40s later, and the key went in 73s
   * after that, when the queue's next recording played (call_9bub4f14mv7ygrtf, Jan 1, 2027). Only
   * on a queue's hold: everywhere else someone is talking, or about to, and the caller works the
   * update in at its turn.
   */
  private actOnUpdate(owner: string, message: string, sentAt: number): void {
    if (this.ended || this.endingCall || this.personHolds()) return;
    if (!this.hold.holding() || this.hold.byPerson() || !this.menuRecovery.heardMenu()) return;
    // A response already under way may have started before the update: look again once it's done.
    if (this.toolsRunning || (this.backOfficeBusy && Date.now() - this.lastHandoffAt < BACK_OFFICE_STALE_MS)) {
      setTimeout(() => this.actOnUpdate(owner, message, sentAt), HANDOFF_QUIET_MS);
      return;
    }
    if (this.lastHandoffAt > sentAt) return;
    this.backOfficeBusy = true;
    this.lastHandoffAt = Date.now();
    this.mark('an update from the user came in on hold; starting the back office');
    this.sendLive({ type: 'response.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: updateOnHoldMessage(owner, message, this.transcript, this.menuRecovery.history()) }] } });
    this.sendLive({ type: 'response.create' });
  }

  /**
   * An update that lands while the goodbye plays out is what the user wanted said on this call: the
   * hang-up waits for the caller to say it. At Acacio's car pickup the rep, past the goodbyes, asked
   * what door they'd find him at; his "pickup is Door 145" came in 3s after end_call, and the
   * hang-up went ahead 5s later (call_1231dariafg1y6mk, Dec 20). If they've hung up, the call ends
   * anyway. Not once the hang-up has gone out, nor on someone who asked not to be called again.
   */
  private keepUpForUpdate(owner: string): boolean {
    if (!this.endingCall || !this.endCallTimer || this.ended) return false;
    clearTimeout(this.endCallTimer);
    this.endCallTimer = null;
    this.endingCall = false;
    this.mark('an update from the user came in while the caller was hanging up: kept the call up for it');
    this.sendLive({
      type: 'session.commentary.append',
      delegation_id: null,
      content: `Don't hang up yet: ${owner} just sent the update above. If they're still on the line, tell them now ("sorry, one more thing"), answer anything they asked that it covers, then say goodbye and hand off to hang up (end_call) again.`,
    });
    return true;
  }

  /**
   * An end_call right after an update from the user, before the hang-up was scheduled, which
   * keepUpForUpdate catches: the update may have come in over a goodbye already being spoken, and
   * the caller says it first. Once per update, so the next end_call hangs up.
   */
  private updateUnsaid(s: Stored): string | null {
    const ago = Date.now() - this.updateAt;
    if (!this.updateAt || ago >= UPDATE_UNSAID_MS) return null;
    this.updateAt = 0;
    const owner = s.person?.name ?? 'the person you work for';
    this.mark(`end_call ${Math.round(ago / 1000)}s after an update from the user: the caller passes it on before hanging up`);
    return `Not hanging up yet: ${owner} sent the update above ${Math.round(ago / 1000)} seconds ago. If you haven't told them and they're still on the line, tell them now ("sorry, one more thing"), answer anything they ask that it covers, then say goodbye and hand off to hang up (end_call) again. If you already told them, hand off to hang up (end_call) again now.`;
  }

  private hangup(reason: string): Promise<void> {
    return this.shutdown(reason);
  }

  // ---- keeping the line warm while the person answers

  /** Acknowledge one pending question once the line has been quiet long enough on both sides. */
  private scheduleHoldingLine(): void {
    if (!this.holding || this.holding.lines >= MAX_HOLDING_LINES || this.ended || this.endingCall) return;
    if (this.holdingTimer) clearTimeout(this.holdingTimer);
    const quietSince = Math.max(this.lastTranscriptAt, this.speechEndsAt);
    const due = quietSince + HOLDING_LINE_QUIET_MS;
    this.holdingTimer = setTimeout(() => this.holdingLine(), Math.max(0, due - Date.now()));
  }

  /**
   * If someone is waiting on us, acknowledge the missing detail and ask for an alternative once.
   * New words reschedule this; nothing fires during a hold, transfer or phone menu.
   */
  private holdingLine(): void {
    this.count('holding line check');
    this.holdingTimer = null;
    const h = this.holding;
    if (!h || !this.waiting.size || this.ended || this.endingCall || this.personHolds() || h.lines >= MAX_HOLDING_LINES) return;
    const quietSince = Math.max(this.lastTranscriptAt, this.speechEndsAt);
    if (Date.now() - quietSince < HOLDING_LINE_QUIET_MS) return this.scheduleHoldingLine();
    const lastThem = [...this.transcript].reverse().find((l) => l.role === 'them');
    if (!lastThem || isPhoneMenu(lastThem.text) || asksUsToWait(lastThem.text) || this.menuRecovery.pending()) return;
    this.mark(`line quiet ${Math.round((Date.now() - quietSince) / 1000)}s while a question is out; acknowledging the missing detail once`);
    this.sendLive({ type: 'session.instructions.append', delegation_id: null, content: holdingLineMessage(h.question, this.setup?.person?.name ?? 'the person you work for') });
    h.lines++;
    this.scheduleHoldingLine();
  }

  // ---- transcript

  private appendTranscript(role: TranscriptLine['role'], delta: string): void {
    if (!delta) return;
    this.count(`transcript ${role}`, delta.length);
    this.lastTranscriptAt = Date.now();
    if (role === 'them' || role === 'caller') this.lastSpokeAt[role] = this.lastTranscriptAt;
    const last = this.transcript[this.transcript.length - 1];
    if (last && last.role === role) last.text += delta;
    else this.transcript.push({ role, text: delta.trimStart(), at: Date.now() });
    if (!this.flushTimer) this.flushTimer = setTimeout(() => void this.flushTranscript(), TRANSCRIPT_FLUSH_MS);
  }

  private async flushTranscript(): Promise<void> {
    this.count('transcript flush');
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const s = await this.load();
    if (!s || !this.transcript.length) return;
    const db = callStore(this.env.DB);
    if (!this.transcriptComplete) {
      // This instance restarted mid-call: keep what the previous one stored instead of overwriting it.
      const row = await db.byId(s.callId);
      this.transcript = mergeTranscript(row?.transcript ? (JSON.parse(row.transcript) as TranscriptLine[]) : [], this.transcript);
      this.transcriptComplete = true;
    }
    await db.saveTranscript(s.callId, this.transcript.map((l) => ({ ...l, text: redact(l.text.trim(), s.redact ?? []) })));
  }

  // ---- heartbeat and time limit

  /**
   * The next alarm: the heartbeat, or the wrap-up/stop time when that comes sooner. Also the point
   * holdExtensionMinutes before the wrap-up, where a hold's credits are first checked
   * (warnLowCredits), and GOODBYE_MS before a stop the credits can't extend (sayGoodbye). Every
   * change to the limit is followed by this, so it also puts the limit on the call's row, where the
   * credit projection of the account's other live calls counts it (callStore.projectCredits).
   */
  private async scheduleAlarm(at = Date.now() + HEARTBEAT_MS): Promise<void> {
    const [wrapAt, stopAt, goodbyeAt] = await Promise.all([this.ctx.storage.get<number>('wrapAt'), this.ctx.storage.get<number>('stopAt'), this.ctx.storage.get<number>('goodbyeAt')]);
    const due = stopAt ?? wrapAt;
    if (due && due !== this.publishedLimit) await this.publishLimit(due);
    const creditsAt = wrapAt && !stopAt ? wrapAt - LIMITS.holdExtensionMinutes * 60_000 : 0;
    const next = Math.min(at, ...[creditsAt, goodbyeAt ?? 0].filter((t) => t > Date.now()));
    await this.ctx.storage.setAlarm(due && due < next ? due : next);
  }

  /**
   * A call with no phone stream here: the instance holding it was reset, or the stream dropped,
   * and nothing has reconnected it. Telnyx is asked once per loss to stream the call here again,
   * and a call whose stream doesn't come back within REATTACH_WAIT_MS of that is ended, unbilled.
   *
   * Ringing, Telnyx takes no streaming command ("This call can't receive streaming_start command
   * because it has not been answered yet"), so a stream lost then waits for pickup, which runs this
   * again (/answered): the ABC Store call lost its stream 54ms after it connected, spent its one
   * reattach on that refusal, and was answered into 9s of silence before it failed
   * (call_9wnkn3unpc0gp1bp, 2026-11-18).
   */
  private async recoverStream(s: SessionSetup, now: number): Promise<void> {
    const row = await callStore(this.env.DB).byId(s.callId);
    if (!row || !ACTIVE.includes(row.status)) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    if (!row.answered_at) {
      await this.ctx.storage.setAlarm(now + HEARTBEAT_MS);
      return;
    }
    const since = (await this.ctx.storage.get<number>('orphanSince')) ?? now;
    await this.ctx.storage.put('orphanSince', since);
    // Billed only if the audio comes back (audioArrived clears it): the business may hang up on the silence first.
    await callStore(this.env.DB).audioLost(s.callId, since);
    const reattachedAt = await this.ctx.storage.get<number>('reattached');
    // The heartbeat and Telnyx's streaming.failed can both get here: one reattach at a time.
    if (this.reattaching) return;
    // Telnyx reconnected the stream on its own while this looked at the call: a reconnect lands a
    // second or so after the drop. Stopping it would stop the call's audio, and the stop comes down
    // that very stream: call_9qtfn22yaz3w2uat's reattach stopped the stream Telnyx had reconnected
    // 0.1s before, and the call was hung up 2.5 minutes into a hold (Dec 16). Its first frame
    // marks the audio back again, over the loss just recorded.
    if (this.phone) {
      this.mark('the stream came back on its own; not reattaching');
      this.audioRecorded = false;
      await this.ctx.storage.delete('orphanSince');
      await this.scheduleAlarm();
      return;
    }
    if (!reattachedAt && s.controlId && s.streamUrl) {
      this.reattaching = true;
      // Listening before the stop is sent: its webhook can reach this session before its answer does.
      const stopped = new Promise<void>((resolve) => (this.streamStopped = resolve));
      try {
        // A call has one slot for a bidirectional stream, and a stream that went dead can still
        // hold it: Telnyx refused the reattach of SoMa Square Apartments' silent stream with "Limit
        // of maximum concurrent bidirectional RTP streaming session reached (1)", and the call
        // failed (call_ysgg915yqhzdoimc). Stopping every stream on the call frees the slot; with
        // none left to stop, Telnyx's refusal of that changes nothing.
        const stop = await telnyx(this.env).stopStreaming(s.controlId).then(
          () => 'stopping' as const,
          (err) => {
            if (callEnded(err)) return 'call ended' as const;
            console.warn('stopping the dead stream failed', s.callId, String(err));
            return 'nothing stopped' as const;
          },
        );
        // The stream closed because the call ended, and its hang-up hasn't reached the call's row
        // yet (an alarm ran 1.2s after Telnyx's hang-up on call_3tai2urataie5tve, 2026-11-18).
        // Nothing to reattach; the next alarm finds it ended.
        if (stop === 'call ended') this.mark('the call ended with its stream; not reattaching');
        else {
          if (stop === 'stopping' && !(await this.ctx.storage.get('streamFailed'))) await this.untilStreamStopped(stopped, s.callId);
          console.warn('reattaching the media stream', s.callId);
          await this.startStream(s.callId, s.controlId, s.streamUrl);
          this.reattachStartedAt = Date.now();
        }
        // Recorded once Telnyx has been asked, not before: an instance reset between the stop and the
        // start (an overloaded one is) left "reattached" recorded with no stream asked for, and the next
        // instance waited out REATTACH_WAIT_MS and failed the call. Asked twice, the stop frees the slot.
        await this.ctx.storage.put('reattached', Date.now());
      } finally {
        this.reattaching = false;
        this.streamStopped = null;
      }
      await this.ctx.storage.setAlarm(Date.now() + REATTACH_WAIT_MS);
      return;
    }
    const giveUpAt = Math.max(since, reattachedAt ?? 0) + REATTACH_WAIT_MS;
    if (now < giveUpAt) {
      await this.ctx.storage.setAlarm(giveUpAt);
      return;
    }
    await this.fail('lost the call audio and could not reconnect it');
  }

  /**
   * Wait for Telnyx to report the stopped stream gone (streaming.stopped), and STREAM_STOPPED_SETTLE_MS
   * more, before its replacement is asked for. A start sent before that can bring a stream that connects and never sends a frame, a
   * fault Telnyx confirmed (ticket 917939): call_qd98c2ncrabt5lma and call_l8cdas3gfxzf1p8q started
   * 132-136ms after the stop, 10ms and 29ms before streaming.stopped, and each reattach brought silence
   * until the call failed; call_nmqigvm3ml5lw7uj's start, 18ms after it, brought the audio back.
   * The webhook can be lost with a reset instance, so the start goes out regardless after
   * STREAM_STOPPED_WAIT_MS: a call left with no stream fails for certain.
   *
   * A stream Telnyx already reported failed (streaming.failed) is not waited for: nothing is left to
   * stop, the stop is taken all the same, and no streaming.stopped follows. On staging
   * (call_bdhamo4dpxw804qk, Dec 9), the stop 17s after streaming.failed got none, and the start right
   * behind it brought the audio back.
   */
  private async untilStreamStopped(stopped: Promise<void>, callId: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<true>((resolve) => (timer = setTimeout(() => resolve(true), STREAM_STOPPED_WAIT_MS)));
    const waitedOut = await Promise.race([stopped.then(() => false), late]);
    clearTimeout(timer);
    if (waitedOut) {
      console.warn(`no streaming.stopped within ${STREAM_STOPPED_WAIT_MS}ms of the stop; starting the stream anyway`, callId);
      return;
    }
    this.mark('telnyx reported the dead stream stopped');
    await new Promise((resolve) => setTimeout(resolve, STREAM_STOPPED_SETTLE_MS));
  }

  /**
   * Ask Telnyx to stream the call here again, asking again while it refuses because the stopped
   * stream still holds the call's one slot: BendBroadband's start, 0.1s after a stop that went
   * through, was refused that way, and the call failed (call_1ys5e2erdl18dix2, 2026-12-07).
   */
  private async startStream(callId: string, controlId: string, streamUrl: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await telnyx(this.env).startStreaming(controlId, streamUrl);
        if (attempt > 1) console.warn('reattached the media stream once its slot was free', callId, `attempt ${attempt}`);
        return;
      } catch (err) {
        if (!streamSlotTaken(err) || attempt === STREAM_START_ATTEMPTS) {
          console.warn('reattach failed', callId, String(err));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, STREAM_SLOT_RETRY_MS * attempt));
      }
    }
  }

  async alarm(): Promise<void> {
    this.count('alarm');
    const s = await this.load();
    if (!s || this.ended) return;
    if (this.holdWrites.length) await this.writeHolds(s.callId);
    const now = Date.now();
    if (!this.phone) {
      await this.recoverStream(s, now);
      return;
    }
    // Nobody ever came on: our caller said hello into a line that never answered with a word or a
    // sound. Hold music and recordings are audible, so a queue is never taken for dead air.
    if (this.answeredAt && !this.heardThem && !this.hold.holding() && !this.personHolds() && now - Math.max(this.answeredAt, this.themAudibleAt) >= DEAD_AIR_MS) {
      await this.hangup('nobody came on the line');
      return;
    }
    // Someone called in and never said a word. Their line made sound, so the check above never
    // fired, and sound alone starts no hold: call_sx6gn72ta6o6toog's caller played a six-minute
    // music loop at us until the call hit its time limit 12 minutes in (2026-11-27).
    if (s.answering && this.answeredAt && !this.heardThem && !this.hold.holding() && !this.personHolds() && now - this.answeredAt >= WORDLESS_CALLER_MS) {
      await this.hangup('nobody on the incoming call said a word');
      return;
    }
    // A menu key put us through, and their side has made no sound since it last did, off hold.
    const deadFor = this.deadTransfer(now);
    if (deadFor !== null) {
      this.mark(`line silent ${Math.round(deadFor / 1000)}s since a menu key put us through, not on hold: a dead transfer`);
      this.note(DEAD_TRANSFER_NOTE);
      await this.hangup('the line went silent after a phone menu transfer');
      return;
    }
    this.maybeRollLive(now);
    const [wrapAt, stopAt] = await Promise.all([this.ctx.storage.get<number>('wrapAt'), this.ctx.storage.get<number>('stopAt')]);
    if (stopAt && now < stopAt) await this.sayGoodbye(s, stopAt, now);
    if (stopAt && now >= stopAt) {
      // Put on hold during the wrap-up: keep waiting instead of hanging up on the queue.
      if (this.hold.holding() && (await this.extendOnHold(s, now))) {
        await this.ctx.storage.delete(['stopAt', 'goodbyeAt']);
        this.timeNote('Ignore the earlier time warning: there is more time now. Stay on the line, stay silent while they have you waiting, and carry on when they come back.');
        await this.scheduleAlarm();
        return;
      }
      // Still talking with them, or the user is on: a couple more minutes rather than hang up mid-sentence.
      // Our speech ends when its audio has played, which can be seconds after its transcript arrived.
      const oursAt = Math.max(this.lastSpokeAt.caller, this.speechEndsAt);
      const person = (await this.loadMachineState()).phase === 'human' && !this.hold.holding() && !this.menuRecovery.heardMenu();
      if (midConversation({ theirsAt: this.lastSpokeAt.them, oursAt, personOn: this.personOn, now, greetedAt: this.hold.greetedAt() ?? 0, person }) && (await this.extendTalk(s, now))) {
        await this.scheduleAlarm();
        return;
      }
      // A stop the balance set is the credits running out, not a length the user chose: 22 of the 28
      // calls that read "time limit" in the 14 days to Dec 27 had nothing left for another minute,
      // Panera and a JetBlue callback cut off mid-sentence among them (Dec 26).
      await this.hangup((await this.creditsEndAt(s, stopAt, now)) ? OUT_OF_CREDITS : 'the call reached its time limit');
      return;
    }
    if (!stopAt && wrapAt && now >= wrapAt) {
      // Still on hold: hold more credits and keep waiting rather than hang up on the queue.
      if (this.hold.holding() && (await this.extendOnHold(s, wrapAt))) {
        await this.scheduleAlarm();
        return;
      }
      await this.ctx.storage.put('stopAt', now + WRAP_UP_MS);
      // With the user on, the caller isn't told to say goodbye over them; at the hard stop they get more time while credits last.
      this.timeNote(`Time is almost up: about ${WRAP_UP_MS / 1000} seconds left. Answer what they just said, then wrap up: get the one thing you still need, say a quick goodbye, and hand off to hang up (end_call).`);
    }
    await this.warnBeforeLimit(s);
    await this.scheduleAlarm();
  }

  /**
   * A notice from the call's clock, which fires wherever the conversation happens to be, so it goes
   * in as quiet context the caller acts on at its next turn. An instruction append can interrupt
   * speech in progress, and the model does not pick its reply back up: What's The Scoop's callback
   * got the wrap-up 0.5s after the owner stopped talking, and the line sat silent 14s until the
   * owner said hello. No notice while the user is on: the caller doesn't wrap up over them.
   */
  private timeNote(content: string): void {
    if (this.personOn) return;
    this.mark(`time note: ${content.slice(0, 40)}`);
    this.lastTimeNote = content;
    this.sendLive({ type: 'session.thinking.append', delegation_id: null, content });
  }

  /**
   * A number from the task the caller just said wrong, or that they read back wrong
   * (number-guard.ts), goes back to the caller to say again at once, unlike a time note: the other
   * side may be typing the wrong one in. Not while the user is on, and not once the call is ending.
   */
  private sayAgain(misses: Misread[]): void {
    for (const { number, by } of misses) {
      if (this.personOn || this.endingCall || this.ended) return;
      // No digits here: zero data retention keeps call content out of the logs.
      this.mark(by === 'them' ? 'they read back a number from its task wrong; caller asked to correct them' : 'caller misread a number from its task; asked to say it again');
      this.sendLive({ type: 'session.commentary.append', delegation_id: null, content: by === 'them' ? readBackCorrection(number) : correction(number) });
    }
  }

  /**
   * A sentence the caller just said a second time (repeat-guard.ts) goes back to it as quiet context
   * for its next turn, as a time note does: it may still be talking. Not while the user is on, and
   * not once the call is ending.
   */
  private heardTwice(line: string | null): void {
    if (!line || this.personOn || this.endingCall || this.ended) return;
    // No words here: zero data retention keeps call content out of the logs.
    this.mark('caller said a sentence a second time; told it they heard it');
    this.sendLive({ type: 'session.thinking.append', delegation_id: null, content: heardTwice(line) });
  }

  /** The guard over what the caller says about the people it works for, by the names in the call's setup. */
  private persons(): PersonGuard {
    const s = this.setup;
    return (this.personGuard ??= new PersonGuard(s?.principals ?? (s?.person ? [s.person.name] : [])));
  }

  /**
   * What the caller just said about the people it works for (person-guard.ts). Answering to their
   * name while they aren't on is set straight at once, as quiet context can't be: the other side is
   * acting on it. A promise to bring them on gets JOIN_PROMISE_MS for the back office to ring them,
   * then the session keeps it (keepJoinPromise). Nothing while the person is on: what the caller says
   * then never reaches the line.
   */
  private personSaid(said: PersonSaid | null): void {
    if (!said || this.personOn || this.ended || this.endingCall) return;
    if (said.kind === 'claimed') {
      // No name here: zero data retention keeps call content out of the logs.
      this.mark('caller answered to the name of the person it works for; told it to set that straight');
      this.sendLive({ type: 'session.commentary.append', delegation_id: null, content: notThem(said.name, Boolean(this.personLeg)) });
      return;
    }
    if (this.personLeg || this.dialingPerson || this.joinPromiseTimer) return;
    this.joinPromiseTimer = setTimeout(() => {
      this.joinPromiseTimer = null;
      void this.keepJoinPromise().catch((err) => console.warn('keeping a join promise failed', this.setup?.callId, String(err)));
    }, JOIN_PROMISE_MS);
  }

  /**
   * The caller told the other side it was bringing the person on, and nothing has rung them since. A
   * hand-off carries no words, so the back office can't know the caller said it: it may have taken
   * the hand-off for something else, as at call_zhl3rruh02i6oiok (Dec 17, 2026), where a question to
   * the customer held it for two minutes while the rep waited for them. So the session rings them
   * itself, as connect_person would; with no phone to ring, the caller is told to set it straight.
   */
  private async keepJoinPromise(): Promise<void> {
    if (this.personLeg || this.dialingPerson || this.personOn || this.ended || this.endingCall) return;
    const s = await this.load();
    const name = s?.person?.name ?? 'the person';
    if (!s?.person?.phone || this.personUnreachable) {
      this.mark('caller promised to bring the person on, with no phone to ring them on; told it to set that straight');
      this.sendLive({ type: 'session.commentary.append', delegation_id: null, content: joinNotPossible(name) });
      return;
    }
    this.mark('caller promised to bring the person on and nothing rang them: ringing them');
    const rang = await this.connectPerson();
    if (!this.personLeg && !this.ended) this.sendLive({ type: 'session.commentary.append', delegation_id: null, content: `${joinNotPossible(name)} (${rang})` });
  }

  /** Record a hold starting or ending on the call, where the bill at hangup reads it. */
  private trackHold(change: HoldChange | null): void {
    const s = this.setup;
    const callId = s?.callId;
    if (!change || !s || !callId) return;
    this.holdWrites.push(change);
    void this.writeHolds(callId);
    this.mark(change.type === 'start' ? `on hold (${holdKind(this.hold.byPerson())})` : `off hold after ${change.seconds}s`);
    // A hold that starts with the time limit already close may be short of credits for it.
    if (change.type === 'start') void this.warnBeforeLimit(s).catch((err) => console.warn('low credit check failed', callId, String(err)));
  }

  /**
   * The hold changes not yet on the call's row, written in order, one at a time: a start lands only
   * on a row with no hold under way, so an end that failed would make the next start a no-op and
   * count everything between as hold. One that fails stays queued, with those after it, and is tried
   * again at the next heartbeat, with the next change, at a restart and at teardown. Kept in storage
   * while any is queued, for a restart to pick up. A D1 overload on Dec 21 failed three of
   * call_u2lz774q1zd1ymbi's hold ends, and its row counted 207s on hold for about 90.
   */
  private writeHolds(callId: string): Promise<void> {
    this.holdWriting = this.holdWriting.then(async () => {
      const db = callStore(this.env.DB);
      while (this.holdWrites.length) {
        const change = this.holdWrites[0];
        try {
          await (change.type === 'start' ? db.holdStarted(callId, change.at) : db.holdEnded(callId, change.at));
        } catch (err) {
          console.warn('hold write failed; trying again', callId, `${this.holdWrites.length} queued`, String(err));
          await this.ctx.storage.put('holdWrites', this.holdWrites);
          this.holdWritesSaved = true;
          return;
        }
        this.holdWrites.shift();
      }
      if (this.holdWritesSaved) await this.ctx.storage.delete('holdWrites');
      this.holdWritesSaved = false;
    }).catch((err) => console.warn('hold writes not saved', callId, String(err)));
    return this.holdWriting;
  }

  /** The call's limit `limitAt` and price on its row (callStore.publishLimit), once per change. A failed write is tried again at the next alarm. */
  private async publishLimit(limitAt: number): Promise<void> {
    const s = await this.load();
    if (!s) return;
    try {
      await callStore(this.env.DB).publishLimit(s.callId, limitAt, s.pricePerMinuteCents);
      this.publishedLimit = limitAt;
    } catch (err) {
      console.warn('limit write failed', s.callId, String(err));
    }
  }

  /** warnLowCredits against the wrap-up point still ahead; none once the call is wrapping up. */
  private async warnBeforeLimit(s: Stored): Promise<void> {
    const [wrapAt, stopAt] = await Promise.all([this.ctx.storage.get<number>('wrapAt'), this.ctx.storage.get<number>('stopAt')]);
    if (wrapAt && !stopAt && Date.now() < wrapAt) await this.warnLowCredits(s, wrapAt);
  }

  /**
   * A hold about to run out of credits: its next time limit `limitAt` is within
   * holdExtensionMinutes and the balance can't fund a full extension there (lowCreditDeadline), so
   * unless credits are added the call wraps up and loses its place in the queue. Queued on the
   * call's row, where the site's every-minute cron emails the user once (services/low-credits.ts):
   * the voice Worker sends no email. Checked when an extension is granted (extendOnHold), on each
   * alarm from holdExtensionMinutes before the limit, and when a hold starts (trackHold). Never on
   * a silent line, which gets no extension whatever the balance (extendOnHold).
   *
   * The deadline assumes the hold under way lasts to the limit, and the account's other live calls
   * take their extensions from the same funds at their own limits (callStore.projectCredits). So
   * each check moves the one queued until the email goes out: a hold that ended and came back has
   * cost full price in between, and another call may have taken credits first. At
   * call_fnprde2sv58ic0wg an advocate put the call on hold three times, and the deadline seen at
   * the first, 15 minutes out, was still the row's when the call hung up at its limit 10 minutes
   * later (Dec 9).
   */
  private async warnLowCredits(s: Stored, limitAt: number): Promise<void> {
    const now = Date.now();
    if (this.ended || this.endingCall || !this.hold.holding() || limitAt - now > LIMITS.holdExtensionMinutes * 60_000 || this.deadHold()) return;
    try {
      const db = callStore(this.env.DB);
      const row = await db.byId(s.callId);
      if (!row?.answered_at || row.status !== 'in_progress' || row.low_credit_email_sent_at || row.low_credit_email_rejected_at) return;
      // The hold runs on to the limit; its start may not have reached the row yet (trackHold).
      const deadline = lowCreditDeadline(await db.projectCredits({ ...row, limitAt, pricePerMinuteCents: s.pricePerMinuteCents, holding: true }, now));
      if (!(await db.lowCredits(s.callId, deadline, now))) return;
      const cover = deadline === null ? 'credits cover the next extension' : `credits cover about ${Math.floor((deadline - now) / 60_000)} more min`;
      this.mark(`low credits on hold: warning ${row.low_credit_at === null ? 'queued' : deadline === null ? 'called off' : 'moved'}, ${cover}`);
    } catch (err) {
      console.warn('low credit warning failed', s.callId, String(err));
    }
  }

  /** How long the phone has carried no audible frame, counted only over frames this instance received (see extendOnHold). */
  private silentFor(): number {
    return this.firstFrameAt ? Date.now() - Math.max(this.themAudibleAt, this.firstFrameAt) : 0;
  }

  /**
   * Why the hold under way gets no more time past the call's limit, or null: its line has been
   * silent SILENT_HOLD_MS when a person asked us to wait, or SILENT_LINE_HOLD_MS on a transfer or a
   * queue (HoldMeter.byPerson), or it has done nothing but ring or play SILENT_HOLD_MS with nobody
   * saying a word since a key put us through or since pickup (HoldMeter.wordlessFor). A transfer
   * nobody picks up in ten minutes is not going to be.
   */
  private deadHold(): string | null {
    const silent = this.silentFor();
    const person = this.hold.byPerson();
    if (silent >= (person ? SILENT_HOLD_MS : SILENT_LINE_HOLD_MS)) return `line silent ${Math.round(silent / 1000)}s on hold (${holdKind(person)})`;
    const rang = this.hold.wordlessFor(Date.now());
    if (rang >= SILENT_HOLD_MS) return `rang or played ${Math.round(rang / 1000)}s with nobody saying a word`;
    return null;
  }

  /**
   * How long their side has been silent (no audible frame, no words) since a menu key put us
   * through, once that reaches DEAD_TRANSFER_MS, or null. Not on hold: a hold is waited on, and only
   * gets no time past the limit once silent (deadHold). Not while the person is on or being rung,
   * whom the caller holds back for. Counted only over this instance's own frames and keys, like
   * silentFor: after a reset it knows of no key, and the call ends at its time limit as before.
   */
  private deadTransfer(now: number): number | null {
    if (!this.keySentAt || !this.firstFrameAt || this.hold.holding() || this.personHolds()) return null;
    const quiet = now - Math.max(this.keySentAt, this.firstFrameAt, this.themAudibleAt, this.lastSpokeAt.them);
    return quiet >= DEAD_TRANSFER_MS ? quiet : null;
  }

  /**
   * The time limit came up during a hold (at the wrap-up point, or at the hard stop when the hold
   * began during the wrap-up): hold up to LIMITS.holdExtensionMinutes more of the account's
   * credits and move the wrap-up point that far past `wrapAt`. False when the line has gone silent,
   * or the balance or the ceiling leaves no room, and the call wraps up as usual.
   */
  private async extendOnHold(s: Stored, wrapAt: number): Promise<boolean> {
    // A hold ends only on someone's words or our caller's reply, and a dead line gives neither. At
    // 3715 California Apartments "we will be with you shortly" started a hold, the transfer behind
    // its 1 went dead after the ringback and never hung up, and nine extensions kept the silent
    // line open 2h13m, $16.88 billed as hold (call_bje9ny6dv8smyujy). But a silent hold is often a
    // person: at Five Below "let me go look, hold on one second" left the line at its noise floor,
    // and a one-minute rule ended the call at its limit 143s later, before they came back
    // (call_x25yrdf0y2pfa497). So on a hold a person asked for silence only counts past
    // SILENT_HOLD_MS, and on a transfer or a queue, which nobody we spoke with comes back to, past
    // SILENT_LINE_HOLD_MS (call_8heaxw0oawgbbp48). A silent hold is never
    // ended or hung up on: it only gets no time past the call's planned length. Quiet counts only
    // over frames this instance received: after a reset the hold resumes with themAudibleAt back at
    // 0, and a live queue would look silent from pickup.
    const dead = this.deadHold();
    if (dead) {
      this.mark(`${dead} at the time limit: not extending`);
      return false;
    }
    const minutes = await this.extendLimit(s, wrapAt, LIMITS.holdExtensionMinutes);
    if (!minutes) return false;
    await this.ctx.storage.put('wrapAt', wrapAt + minutes * 60_000);
    this.mark(`still on hold at the time limit: held ${minutes} more min`);
    // The next limit is now at most holdExtensionMinutes away: see whether the credits cover it.
    await this.warnLowCredits(s, wrapAt + minutes * 60_000);
    return true;
  }

  /**
   * The hard stop came up mid-conversation: hold up to LIMITS.talkExtensionMinutes more credits,
   * move the stop that far out, and tell the caller to finish. Checked again at the new stop, so a
   * conversation that keeps going keeps getting time, up to the balance and the ceiling. When these
   * are the last minutes the credits pay for, the caller is told so, and told again GOODBYE_MS
   * before the stop (sayGoodbye): it doesn't start what it can't finish.
   */
  private async extendTalk(s: Stored, now: number): Promise<boolean> {
    const minutes = await this.extendLimit(s, now, LIMITS.talkExtensionMinutes);
    if (!minutes) return false;
    const stopAt = now + minutes * 60_000;
    const last = await this.creditsEndAt(s, stopAt, now);
    await this.ctx.storage.put('stopAt', stopAt);
    if (last) await this.ctx.storage.put('goodbyeAt', stopAt - GOODBYE_MS);
    else await this.ctx.storage.delete('goodbyeAt');
    const more = `${minutes} more minute${minutes === 1 ? '' : 's'}`;
    this.mark(`still talking at the time limit: ${more} to finish${last ? ', the last the credits pay for' : ''}`);
    this.timeNote(
      last
        ? `They're still talking with you, so you have ${more}, the last the credits pay for: the call cuts off when it's up. Don't start anything new, ask them to hold, or stop to check with the person you work for. Answer what they just said, get the one thing you still need, then say a quick goodbye and hand off to hang up (end_call). If they need an answer only the person you work for has, say you'll get back to them with it.`
        : `They're still talking with you, so you have ${more}. Finish this conversation: get what you still need, then say a quick goodbye and hand off to hang up (end_call).`,
    );
    return true;
  }

  /**
   * GOODBYE_MS before a stop the credits can't extend (extendTalk), the caller is told to say
   * goodbye now. Credits added since then call it off, and the stop extends as usual.
   */
  private async sayGoodbye(s: Stored, stopAt: number, now: number): Promise<void> {
    const goodbyeAt = await this.ctx.storage.get<number>('goodbyeAt');
    if (!goodbyeAt || now < goodbyeAt) return;
    await this.ctx.storage.delete('goodbyeAt');
    if (this.endingCall) return;
    if (!(await this.creditsEndAt(s, stopAt, now))) {
      this.mark('credits were added before the last stop: no goodbye warning');
      return;
    }
    this.timeNote(`About ${Math.max(5, Math.round((stopAt - now) / 1000))} seconds left, and the credits are used up: the call cuts off then. Say a quick goodbye now and hand off to hang up (end_call).`);
  }

  /**
   * Whether the credits run out at `stopAt`: the call, talking, gets nothing more there, with the
   * account's other live calls drawing on the same funds at their limits first
   * (callStore.projectCredits). Never for an unmetered account or a call that reaches its ceiling
   * first. A failed read counts as no: the call ends at its stop as it did before.
   */
  private async creditsEndAt(s: Stored, stopAt: number, now: number): Promise<boolean> {
    try {
      const db = callStore(this.env.DB);
      const row = await db.byId(s.callId);
      if (!row?.answered_at) return false;
      const { runsOutAt } = await db.projectCredits({ ...row, limitAt: stopAt, pricePerMinuteCents: s.pricePerMinuteCents, holding: false }, now);
      return runsOutAt === stopAt;
    } catch (err) {
      console.warn('last credits check failed', s.callId, String(err));
      return false;
    }
  }

  /**
   * Up to `want` more minutes past `from`, never past Telnyx's ceiling. Returns the minutes
   * granted, 0 when the balance or the ceiling leaves no room.
   */
  private async extendLimit(s: Stored, from: number, want: number): Promise<number> {
    const row = await callStore(this.env.DB).byId(s.callId);
    if (!row?.answered_at) return 0;
    const room = Math.min(want, Math.floor((ceilingAt(row.answered_at) - from) / 60_000));
    if (room < 1) return 0;
    // Hold and talk extensions share one count: each is its own ledger hold (hold:<call>:<n>).
    const n = ((await this.ctx.storage.get<number>('holdExtensions')) ?? 0) + 1;
    const minutes = await callStore(this.env.DB).extend(row, room, s.pricePerMinuteCents, n, Date.now());
    if (!minutes) return 0;
    await this.ctx.storage.put('holdExtensions', n);
    return minutes;
  }

  // ---- teardown

  private async fail(error: string): Promise<void> {
    const s = await this.load();
    if (s) await callStore(this.env.DB).finish(s.callId, { status: 'failed', error, pricePerMinuteCents: s.pricePerMinuteCents });
    await this.shutdown(error);
  }

  /** Close both sockets and make sure the phone leg is down too (a no-op if it already is). */
  private shutdown(reason: string): Promise<void> {
    this.closing ??= this.teardown(reason);
    return this.closing;
  }

  private async teardown(reason: string): Promise<void> {
    this.ended = true;
    this.liveConnectAbort?.abort();
    this.dropStandby();
    // A socket dialed for a call that was never picked up closes unused (a dial still going was just aborted).
    const unused = this.preconnected;
    this.preconnected = null;
    void unused?.then(
      (res) => {
        res.webSocket?.accept();
        res.webSocket?.close(1000, 'call not picked up');
      },
      (err) => console.warn('preconnect', String(err)),
    );
    if (this.unansweredTimer) clearTimeout(this.unansweredTimer);
    if (this.handoffTimer) clearTimeout(this.handoffTimer);
    if (this.joinPromiseTimer) clearTimeout(this.joinPromiseTimer);
    if (this.holdingTimer) clearTimeout(this.holdingTimer);
    if (this.endCallTimer) clearTimeout(this.endCallTimer);
    if (this.rollTimer) clearTimeout(this.rollTimer);
    if (this.replacing) clearTimeout(this.replacing.timer);
    for (const finish of this.waiting.values()) finish(null);
    if (this.playout.total.gaps) this.mark(`caller audio ran dry ${this.playout.total.gaps} times in all (${Math.round(this.playout.total.gapMs)}ms of speech lost)`);
    console.log('call session ending:', reason);
    const s = await this.load();
    // The bill at hangup reads the row's hold: a change still queued goes in first when we can.
    if (s && this.holdWrites.length) await this.writeHolds(s.callId);
    if (s?.controlId && reason !== 'hangup webhook') {
      // Our side is ending the call: say why before the hangup webhook finishes the row (a stopped
      // stream only when the other side didn't hang up first: call-store.ts STREAM_STOPPED).
      await callStore(this.env.DB).hangingUp(s.callId, reason).catch((err) => console.warn('end reason', String(err)));
      await telnyx(this.env).hangup(s.controlId).catch((err) => console.warn('hangup', String(err)));
    }
    if (this.personLeg) await telnyx(this.env).hangup(this.personLeg).catch((err) => console.warn('person hangup', String(err)));
    await this.flushTranscript().catch((err) => console.warn('transcript flush', String(err)));
    if (this.live?.readyState === WebSocket.OPEN) {
      this.sendLive({ type: 'session.close' });
      setTimeout(() => this.live?.close(1000, 'call ended'), 1000);
    }
    if (this.phone?.readyState === WebSocket.OPEN) this.phone.close(1000, 'call ended');
    await this.ctx.storage.deleteAlarm();
    await closeDatabase(this.env as Env & { HYPERDRIVE?: { connectionString?: string } }).catch(() => {});
  }
}

export type { CallRow };
