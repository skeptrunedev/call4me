import type { TranscriptLine } from '../services/call-store';

/**
 * Patching the person (call4me's user) into a live call. Their phone is rung as a listen-only
 * supervisor. Ringing to join, they are put on the call the moment they pick up: Telnyx refuses
 * to play a prompt on a supervisor leg, so nothing could tell them to press a key, and people
 * talked into a call nobody heard. Once they're on, the caller goes quiet until they leave: the
 * caller and the person can't hear each other (see joinedMessage). In listen mode they stay
 * listen-only for as long as they like and the caller carries on, and they hear both sides.
 * A ring to join that ends unanswered is settled for the call: the caller is told they can't be
 * reached, and doesn't ring again on its own.
 */

/**
 * 'join': ring them onto the call, where the other side hears them as soon as they answer (a
 * voicemail answering is patched in too; that's accepted). 'listen': ring them to listen in for as
 * long as they like while the caller keeps working; they can press 1 anytime to join, and then the
 * caller goes quiet as for 'join'.
 */
export type PersonMode = 'join' | 'listen';

/** Whether the caller holds back (no forced hand-offs) for the person's leg: ringing to join, or on the call. */
export function callerHoldsFor(leg: { ringing: boolean; on: boolean; mode: PersonMode }): boolean {
  return leg.on || (leg.ringing && leg.mode === 'join');
}

/**
 * What the person's leg ending means for the caller: they left the call, a ring to join went
 * unanswered (or voicemail), or they just stopped listening, which the caller needn't hear about.
 */
export function legEnded(mode: PersonMode, wasOn: boolean): 'left' | 'unreachable' | 'stopped-listening' {
  if (wasOn) return 'left';
  return mode === 'listen' ? 'stopped-listening' : 'unreachable';
}

/** What connect_person returns while they're already listening: they join by pressing 1. */
export function listeningMessage(owner: string): string {
  return `${owner} is listening in on this call. If they press 1 they join it, the other side hears them, and you go quiet until they leave. Until then, keep handling it yourself.`;
}

/**
 * What the caller is told when the person comes on the call. The caller can't hear the person: their
 * voice, mixed in by Telnyx as a barging supervisor, never reaches the caller's stream. Told for
 * two weeks that everyone could hear everyone, the caller heard questions meant for the person,
 * heard no answer, and answered them itself over the person: a date of birth at Vidéotron
 * (call_bai3hadrpqh08a9r, Nov 20), consent at Apple (call_bwvocr5a999y005i, Nov 15), and at Spectrum
 * three made-up verification codes and "Yes, I authorize you to discuss the account with me" before
 * Anna spoke (call_9hr5465c2jrqm2le, Nov 23). So the caller goes quiet while they're on, as it did
 * before Nov 12, and nothing it says reaches the line (session.ts drops it).
 */
export function joinedMessage(owner: string): string {
  return `${owner} has joined the call and is talking to the other side directly. You can't hear ${owner}, and nothing you say reaches the call while they're on it. Stay completely silent and don't use any tools. Keep listening to the other side so you know where things stand; you'll be told when ${owner} hands the call back to you.`;
}

/**
 * What the caller is told once the person's phone is ringing to join. Told only "one sec, getting
 * James on the line", our caller said nothing more, and a collections agent took the man who came
 * on for a stranger: she asked for his account number and SSN, then refused the call
 * (call_yxsbo2wdmpee1i9d, Dec 1 2026). A ring started by the connect condition comes while the
 * caller has nothing to say, so this is what makes it speak (session.commentary).
 */
export function ringingMessage(owner: string): string {
  return `${owner}'s phone is ringing to join the call. Before they come on, tell the other side in one short sentence who is joining and why, so ${owner} doesn't come on to someone who knows nothing: ${owner}'s full name, who they are to this call (the account holder, the patient, the customer), what they're joining for, and any account or reference number from your task. Like: "I'm getting ${owner}, the account holder, on the line now to verify the account and go over the payment plan." If you've just told them that, don't say it again. Then stay quiet until ${owner} joins.`;
}

/** The caller has been quiet this long: what it had to say about who's joining is said. */
const BRIEF_QUIET_MS = 700;
/** The caller hasn't started a line this long after the ring: it isn't going to. */
const BRIEF_DUE_MS = 5_000;
/** The longest someone who picked up waits, listening, before they're on the call. */
export const JOIN_WAIT_MS = 10_000;

/**
 * How long someone who has picked up a ring to join waits before they're put on the call (0: now).
 * They hear the call meanwhile, the caller telling the other side who they are among it (ringingMessage),
 * but nobody hears them. Joining clears whatever the caller still has queued, and people pick up
 * quickly: James answered 9s after the ring, staging's test phone 2.5s, before the caller had started.
 * So they join once the caller has started a line since the ring (spokeSinceRing) and has been quiet
 * for a beat; a caller that never starts one by BRIEF_DUE_MS isn't waited on, and nobody waits past
 * JOIN_WAIT_MS. speechEndsAt is when the caller's last audible audio finishes playing.
 */
export function joinDelay(s: { now: number; ringingAt: number; answeredAt: number; speechEndsAt: number; spokeSinceRing: boolean }): number {
  const quietAt = s.speechEndsAt + BRIEF_QUIET_MS;
  const briefed = s.spokeSinceRing ? quietAt : Math.max(quietAt, s.ringingAt + BRIEF_DUE_MS);
  return Math.max(0, Math.min(briefed, s.answeredAt + JOIN_WAIT_MS) - s.now);
}

export function leftMessage(owner: string): string {
  return `${owner} has left the call and handed it back to you. You couldn't hear what ${owner} said, only the other side. Pick up where they left off: say something short like "Hi, I'm back on for ${owner}", then keep working on the task. If it's already done, say bye and hand off to hang up.`;
}

/**
 * The call's note when a ring to join ends unanswered, from the leg's SIP code. A phone that
 * declines the call (603, or 607/608 for a call marked unwanted) is refusing the call4me number,
 * which the person can fix. Anna's phone declined all three rings from her call4me number within
 * 0.6s (Nov 23, 2026), and each note read "no answer or voicemail", so nothing told her agent that.
 *
 * The same 603 also comes from a carrier refusing the call before it rings, which Telnyx's hangup
 * names in `cause` (its hangup_cause): network_blocked. Then the phone never saw the call and
 * nothing the person sets on it lets the number through. jbb@scryent.com's carrier refused all
 * three rings from his new call4me number on its caller ID check ("Bad identity Info", Dec 11),
 * and each note told his agent he had declined them.
 */
export function unreachableNote(owner: string, from: string | undefined, sip: string | null | undefined, cause?: string | null): string {
  if (cause === 'network_blocked') {
    return `${owner}'s phone network blocked the call${from ? ` from ${from}` : ''} before it rang, so it never reached ${owner}'s phone: ${owner} didn't decline it, and saving the number as a contact won't get it through`;
  }
  if (sip === '603' || sip === '607' || sip === '608') {
    return `${owner}'s phone declined the call${from ? ` from ${from}: it may be on Do Not Disturb or blocking unknown callers, and saving ${from} as a contact lets it ring through` : ''}`;
  }
  if (sip === '486' || sip === '600') return `${owner}'s line was busy`;
  return `${owner} didn't join (no answer or voicemail)`;
}

export function unreachableMessage(owner: string): string {
  return `${owner} couldn't be reached (no answer, or their voicemail picked up). Don't try to connect them again on this call. Tell them ${owner} isn't available right now and ask whether they can call ${owner} back, or carry on with whatever you can do without them.`;
}

export function alreadyUnreachable(owner: string): string {
  return `${owner} couldn't be reached a moment ago, so don't ring again on this call. ${unreachableMessage(owner)}`;
}

/** One message of a voice session's startup history (session.start's `input`). */
export type LiveInput = { type: 'message'; role: 'developer' | 'user' | 'assistant'; content: [{ type: 'input_text' | 'output_text'; text: string }] };

/**
 * GPT-Live takes at most 128 messages and 8,192 tokens of startup history, and refuses the whole
 * session over either. There's no tokenizer here: the history stays at 6,000 by an estimate
 * (tokens), which leaves room where the estimate runs low.
 */
const RESUME_MESSAGES = 128;
const RESUME_TOKENS = 6_000;
/** A message's rendering on top of its text. */
const MESSAGE_TOKENS = 4;
/** A call's first lines say how it got where it is: the menu path, and facts like a confirmation code. */
const RESUME_FIRST_LINES = 6;
/**
 * No one line takes more. Our caller stays silent on hold, so every repeat of the queue's recording
 * runs into one line of theirs, and after an hour on hold that line is the hour; its end is where
 * the call is.
 */
const RESUME_LINE_TOKENS = 400;
const RESUME_KEYS_TOKENS = 400;

/**
 * A token for every four letters of a word (with the space before it), and one for every other
 * character. Against GPT-Live's own count: a third high for English and French, two to four times
 * for Japanese, Chinese, Korean, Arabic and Hindi, and about right for a code spelled out ("K X 7
 * 4 Q 2"), a token a character with its spaces, which overran 8,192 when counted at four
 * characters a token. RESUME_TOKENS leaves the rest.
 */
export function tokens(text: string): number {
  let n = 0;
  for (const [run] of text.matchAll(/ ?[A-Za-z]+|[^A-Za-z]/gu)) n += /[A-Za-z]/.test(run) ? Math.ceil(run.trimStart().length / 4) : 1;
  return n;
}

/** The end of `text`, within `max` tokens. */
export function lastTokens(text: string, max: number): string {
  if (tokens(text) <= max) return text;
  const chars = [...text];
  // The shortest cut whose rest fits; a later start never costs more.
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tokens(`…${chars.slice(mid).join('')}`) <= max) hi = mid;
    else lo = mid + 1;
  }
  return `…${chars.slice(lo).join('')}`;
}

/** What a voice session that takes a call over mid-way is told about it (resumeInput). */
export interface CallSoFar {
  transcript: TranscriptLine[];
  /** When the business put us on hold, while it still has us waiting. */
  holdSince: number | null;
  /** The keys pressed so far (MenuRecovery.history). */
  keys: string;
  /** What the voice model was told along the way that still stands, word for word: a question that got no answer, the person on the call, the time running out. */
  standing: string[];
  now: number;
}

/**
 * The startup history for a voice session that takes a call over mid-way: a session lost with
 * its phone stream (detachLive), one replaced after a reset, and one that rolls over before
 * GPT-Live's session limit (maybeRollLive). The call's lines as the conversation (theirs as the
 * user's, our caller's as the assistant's, notes as the developer's), then a note on where the
 * call stands, so it carries on instead of greeting them again. A long call keeps its first lines
 * and as many of its latest as fit.
 */
export function resumeInput(c: CallSoFar): LiveInput[] {
  const message = (role: LiveInput['role'], text: string): LiveInput => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] });
  const lines = c.transcript
    .filter((l) => l.text.trim())
    .map((l) => message(l.role === 'them' ? 'user' : l.role === 'caller' ? 'assistant' : 'developer', lastTokens(`${l.role === 'note' ? 'note: ' : ''}${l.text.trim()}`, RESUME_LINE_TOKENS)));
  const minutes = c.holdSince === null ? 0 : Math.max(1, Math.round((c.now - c.holdSince) / 60_000));
  const note = message('developer', [
    "You are back on the SAME call, mid-conversation: the messages before this one are the call so far, and the assistant's lines are what you said. Do not greet them or introduce yourself again, and do not repeat what you already said. Carry on from where it left off; if they were in the middle of something, wait for them. If they ask, say the line cut out for a second.",
    c.holdSince === null ? '' : `They put you on hold ${minutes} minute${minutes === 1 ? '' : 's'} ago, and you are still waiting. Stay completely silent through hold music and recordings, and speak only once a person talks to you.`,
    `Keys pressed on this call so far:\n${lastTokens(c.keys, RESUME_KEYS_TOKENS)}`,
    ...c.standing,
  ].filter(Boolean).join('\n\n'));
  const cost = (m: LiveInput) => tokens(m.content[0].text) + MESSAGE_TOKENS;
  const leftOut = (n: number) => message('developer', `(${n} more lines of the call came here, left out for length.)`);
  // Room for the note, and for the marker where lines were left out.
  let budget = RESUME_TOKENS - cost(note) - cost(leftOut(lines.length));
  let slots = RESUME_MESSAGES - 2;
  const take = (m: LiveInput) => {
    if (!slots || cost(m) > budget) return false;
    budget -= cost(m);
    slots--;
    return true;
  };
  const first: LiveInput[] = [];
  for (const m of lines.slice(0, RESUME_FIRST_LINES)) {
    if (!take(m)) break;
    first.push(m);
  }
  const latest: LiveInput[] = [];
  for (let i = lines.length - 1; i >= first.length && take(lines[i]); i--) latest.unshift(lines[i]);
  const left = lines.length - first.length - latest.length;
  return [...first, ...(left ? [leftOut(left)] : []), ...latest, note];
}

/**
 * The transcript to store: what is already stored, then what this session instance has heard
 * since. A session instance that restarts mid-call (a deploy) starts with an empty transcript,
 * and writing that alone erased everything said before it.
 */
export function mergeTranscript(stored: TranscriptLine[], local: TranscriptLine[]): TranscriptLine[] {
  const last = stored.length ? stored[stored.length - 1].at : -Infinity;
  return [...stored, ...local.filter((l) => l.at > last)];
}
