import { pcmuMs } from './dtmf';

/**
 * GPT-Live makes sounds that aren't answers, and a recording that listens for speech takes them
 * as one: GE Appliances' menu heard "Okay." of "Okay. Schedule a repair." and said "Sorry, I didn't
 * get that", heard "Hmm." of "Hmm. No." and said "That input was invalid", and got "mm-hmm" over
 * its greeting (Kate's call_ldb8bzvlopko2yzl, Nov 25). The prompt says not to (prompt.ts
 * BACKCHANNEL_POLICY) and an evaluation against GE's prompts still got "Mm-hmm. Schedule a repair."
 * (scripts/eval-speech-menu.ts). A prompt can't guarantee silence: OpenAI's answer is to check
 * speech before it plays. So the session holds each stretch of the caller's speech that may say
 * nothing to whoever hears it (Line) until its words are known, and drops a stretch that does.
 *
 * GPT-Live's transcript runs 200-300ms ahead of its audio, so a stretch's first words have arrived
 * by the time its sound does: speech that starts with a real word plays without delay, and only a
 * stretch whose words so far are filler waits. A stretch with no words ahead of it plays, as does a
 * filler said in the same breath as the answer ("okay schedule a repair"): recognizers take a
 * breath whole and match the answer in it, and cutting it would take word timings GPT-Live doesn't give.
 */

const collapse = (word: string) => word.toLowerCase().replace(/(.)\1+/gu, '$1');
/** Sounds with no answer in them, repeated letters collapsed ("hmmm" is "hm", "mm-hmm" is "m-hm"). "Yeah" and "sure" answer a yes-or-no question, so they're not here. */
const FILLERS = ['uh', 'um', 'uhm', 'hm', 'm', 'mhm', 'm-hm', 'uh-huh', 'ah', 'oh', 'okay', 'ok', 'äh', 'ähm', 'öh', 'euh', 'eh', 'ehm'];
/**
 * Words a listener says to show they're following ("got it" is two of them), collapsed the same way,
 * in the languages calls are made in. In English only, "Alles klar." went out twice into Zoo Basel's
 * pauses mid-sentence, and the employee heard the caller talking over them (call_xcqby3ixr2e4t7fa, Dec 31, 2026).
 */
const ACKNOWLEDGMENTS = [
  ...['yeah', 'yep', 'yup', 'sure', 'right', 'gotcha', 'got', 'it', 'perfect', 'great', 'awesome', 'cool', 'alright', 'nice', 'wow', 'totally', 'exactly'],
  ...['ja', 'genau', 'alles', 'klar', 'gut', 'super', 'prima', 'perfekt', 'stimmt', 'verstanden'],
  ...['oui', 'ouais', "d'accord", 'parfait', 'génial', 'voilà', 'très', 'bien', 'entendu', 'exactement'],
  ...['sí', 'vale', 'claro', 'perfecto', 'genial', 'dale', 'bueno', 'exacto', 'entendido'],
  ...['sì', 'certo', 'perfetto', 'esatto', 'va', 'bene', 'ecco'],
  ...['sim', 'perfeito', 'beleza', 'exato', 'tá'],
].map(collapse);

/**
 * Who hears the caller, which decides what of its speech says nothing to them. An automated line
 * takes "okay" and "mm-hmm" as answers. A person still talking is cut off by them, and by "yeah"
 * and "gotcha" too: GPT-Live says them in the pauses people leave mid-sentence, and the person
 * stops (Rebel Fund, Dec 6: "Oh, about five" / "Yeah." / "pounds."). A person waiting on the caller
 * hears them as answers, and only a sound such as "[lip smack]" or "[sigh]" says nothing to them.
 */
export type Line = 'automated' | 'talking' | 'waiting';
const NOISE: Record<Line, string[]> = { automated: FILLERS, talking: [...FILLERS, ...ACKNOWLEDGMENTS], waiting: [] };
/**
 * A person who made a sound this recently is still talking: their pause is mid-sentence. Against a
 * receptionist pausing 300-900ms mid-sentence (scripts/eval-backchannel.ts), GPT-Live's listening
 * sounds came 8-509ms after their last sound, and its replies 742ms or more after they finished.
 */
export const TALKING_MS = 600;

/**
 * Who hears the caller now. Whoever made a sound under TALKING_MS ago is still talking, a person or
 * a recording, and "yeah" and "gotcha" are kept off them along with "okay" and "mm-hmm". Past that,
 * an `automated` line still has "okay" and "mm-hmm" kept off it, and a person waits on the caller.
 * Telling a person still talking apart only on a line never taken for automated left everyone reached
 * through a phone menu, or after the carrier called the greeting automated, open to "Yeah." and
 * "Great." in their pauses for the rest of the call: Soma Insurance's underwriter and reps
 * (call_d8dfg1l0xlpljuao, Dec 11; call_0dx6jotseg4f9k6l, Dec 14).
 */
export function hearing(automated: boolean, sinceTheirSoundMs: number): Line {
  if (sinceTheirSoundMs < TALKING_MS) return 'talking';
  return automated ? 'automated' : 'waiting';
}

/** Silence that ends a stretch: GPT-Live pauses at least this long after a sentence, not between words. */
const GAP_MS = 160;
/** A stretch still undecided after this much audio plays: no filler runs this long. */
const MAX_HOLD_MS = 1_500;
/** Words that never got a sound, after this much silence: a breath transcribed as "[breath]". */
const UNSPOKEN_MS = 1_500;

/** A stretch's words, without bracketed sounds and the punctuation around each word. */
const wordsOf = (text: string) =>
  text
    .replace(/\[[^\]]*\]?/g, ' ')
    .replace(/’/g, "'")
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(Boolean);

/**
 * The caller saying its hang-up aloud, the hand-off spoken instead of made: "Thanks so much for
 * your help. Bye. End the call." (call_jsb2x1e19g785q14, Dec 20), and "End the call", "I'll end the
 * call" and "Sure, ending the call" on four calls in the two weeks before, and in German "Merci, bye.
 * Und auflegen." (call_h35zssrvlspzb7pm, Dec 31, 2026). The prompt says to hang up without a word
 * (prompt.ts delegationPolicy) and had already named "'Kay, hanging up." (Nov 29): the voice model
 * finds other words for it, so a stretch that is nothing but one says nothing to anyone.
 */
// Only words seen leading one: a stretch is held while its words so far may still become a hang-up,
// and "I'm" and "Let me" start over a thousand caller sentences a fortnight without ever leading one.
const spokenHangUps = (leads: string[][], cores: string[][], tails: string[][]) => leads.flatMap((lead) => cores.flatMap((core) => tails.map((tail) => [...lead, ...core, ...tail])));
const HANG_UPS = [
  ...spokenHangUps([[], ["i'll"]], [['end', 'the', 'call'], ['end', 'call'], ['ending', 'the', 'call'], ['ending', 'call'], ['hang', 'up'], ['hanging', 'up']], [[], ['now']]),
  ...spokenHangUps([[], ['und']], [['auflegen'], ['anruf', 'beenden'], ['gespräch', 'beenden']], [[], ['jetzt']]),
];
/** What may lead a spoken hang-up in the same stretch: "Sure, ending the call", "'Kay, hanging up." */
const HANG_UP_LEAD = new Set([...FILLERS, ...ACKNOWLEDGMENTS, 'kay']);

/** Whether `words` are a spoken hang-up (`said`), may still become one as more come in (`maybe`), or neither. */
function hangUp(words: string[], growing: boolean): 'said' | 'maybe' | 'no' {
  let lead = 0;
  while (lead < words.length && HANG_UP_LEAD.has(collapse(words[lead]))) lead++;
  const rest = words.slice(lead).map((w) => w.toLowerCase());
  if (!rest.length) return 'no';
  let verdict: 'maybe' | 'no' = 'no';
  for (const phrase of HANG_UPS) {
    if (rest.length > phrase.length) continue;
    const last = rest.length - 1;
    if (!rest.every((w, i) => w === phrase[i] || (growing && i === last && phrase[i].startsWith(w)))) continue;
    if (rest.length === phrase.length && rest[last] === phrase[last]) return 'said';
    verdict = 'maybe';
  }
  return verdict;
}

/** Whether words the gate kept off the line were the caller saying its hang-up aloud (HANG_UPS). */
export const narratesHangUp = (text: string) => hangUp(wordsOf(text), false) === 'said';

/**
 * What a stretch's words say so far: speech as soon as one real word is in, filler only once the
 * stretch is over (`done`), since more words may follow "Okay." in the same breath. A stretch that
 * is only the caller saying it hangs up (HANG_UPS) is filler to everyone.
 */
export function judge(text: string, done: boolean, line: Line): 'speech' | 'filler' | 'undecided' {
  // Sounds GPT-Live transcribes in brackets ("[breath]", "[lip smack]") are filler, and one still being written may be.
  const open = /\[[^\]]*$/.test(text);
  const words = wordsOf(text);
  const growing = !done && !open && !/[\s\p{P}]$/u.test(text);
  const spoken = hangUp(words, growing);
  if (spoken === 'said') return done ? 'filler' : 'undecided';
  if (spoken === 'maybe' && !done) return 'undecided';
  const noise = NOISE[line];
  for (const [i, word] of words.entries()) {
    const c = collapse(word);
    if (noise.includes(c)) continue;
    // The last word may still be coming in: "Mm-h" may end "mm-hmm", "O" may end "okay".
    if (growing && i === words.length - 1 && noise.some((f) => f.startsWith(c))) return 'undecided';
    return 'speech';
  }
  if (!done) return 'undecided';
  // Punctuation alone is a sound with no word in it; nothing at all is a stretch the gate never held.
  return words.length || open || /\p{P}/u.test(text) ? 'filler' : 'speech';
}

/** What the session does with the caller's output now: audio to play in order, words now on the line, and words kept off it. */
export interface GateOut {
  play: string[];
  words: string;
  dropped: string;
}

export class FillerGate {
  private state: 'quiet' | 'judging' | 'playing' = 'quiet';
  /** The stretch being judged: its audio and words. */
  private held: string[] = [];
  private heldMs = 0;
  private words = '';
  /**
   * Words that came during a pause or before any sound: the next stretch's, unless this one goes
   * on. Once they hold a real word they're on the transcript already (`nextSpeech`), and the sound
   * they lead plays.
   */
  private next = '';
  private nextSpeech = false;
  private nextQuietMs = 0;
  /** Silent audio since the stretch's last sound, in ms of audio (GPT-Live streams faster than it plays). */
  private silentMs = 0;

  /** The caller's words, which arrive ahead of their audio, as `line` hears them. Returns the ones already on the line. */
  hear(delta: string, line: Line): string {
    if (this.silentMs === 0 && this.state === 'playing') return delta;
    if (this.silentMs === 0 && this.state === 'judging') {
      this.words += delta;
      return '';
    }
    if (this.nextSpeech) return delta;
    this.next += delta;
    // In a held stretch's pause they wait with it, to keep the transcript in order however it ends.
    return this.state === 'judging' ? '' : this.speakNext(line);
  }

  /** The waiting words, onto the transcript once they hold a real word. */
  private speakNext(line: Line): string {
    if (!this.next || judge(this.next, false, line) !== 'speech') return '';
    const words = this.next;
    this.next = '';
    this.nextSpeech = true;
    return words;
  }

  /** A chunk of the caller's audio, as `line` hears it. */
  audio(payload: string, audible: boolean, line: Line): GateOut {
    const out: GateOut = { play: [], words: '', dropped: '' };
    const ms = pcmuMs(payload);
    if (this.state === 'quiet') {
      if (!audible) {
        this.expireNext(ms, out, line);
        out.play.push(payload);
        return out;
      }
      // Only a stretch led by words that may be filler waits. One with no words ahead of it is a
      // sound the transcript missed, or words running late: it plays, as before the gate.
      this.state = this.next && !this.nextSpeech ? 'judging' : 'playing';
      this.held = [];
      this.heldMs = 0;
      this.words = '';
    }
    if (audible) {
      this.silentMs = 0;
      // Words that came in a pause belong to this stretch after all: it went on.
      if (this.state === 'judging' && this.nextSpeech) this.state = 'playing';
      if (this.state === 'playing') {
        this.release(out);
        out.words += this.next;
      } else this.words += this.next;
      this.next = '';
      this.nextSpeech = false;
      this.nextQuietMs = 0;
    } else this.silentMs += ms;
    const done = this.silentMs >= GAP_MS;
    if (this.state === 'playing') {
      out.play.push(payload);
      if (done) this.state = 'quiet';
      return out;
    }
    this.held.push(payload);
    this.heldMs += ms;
    const verdict = judge(this.words, done, line);
    if (verdict === 'filler') {
      out.dropped = this.words;
      this.held = [];
      this.heldMs = 0;
      this.words = '';
      this.state = 'quiet';
      out.words = this.speakNext(line);
    } else if (verdict === 'speech' || this.heldMs >= MAX_HOLD_MS) {
      this.release(out);
      this.state = done ? 'quiet' : 'playing';
    }
    return out;
  }

  /** Everything held, dropped: the caller was kept off the line, and what it held must not play later. */
  reset(): void {
    if (this.state === 'judging') this.state = 'quiet';
    this.held = [];
    this.heldMs = 0;
    this.words = '';
    this.clearNext();
  }

  private release(out: GateOut): void {
    out.play.push(...this.held);
    out.words += this.words;
    this.held = [];
    this.heldMs = 0;
    this.words = '';
  }

  private clearNext(): void {
    this.next = '';
    this.nextSpeech = false;
    this.nextQuietMs = 0;
  }

  /** Words with no sound after them for a while were never said aloud: a breath's "[breath]" is dropped. */
  private expireNext(ms: number, out: GateOut, line: Line): void {
    if (!this.next && !this.nextSpeech) return;
    this.nextQuietMs += ms;
    if (this.nextQuietMs < UNSPOKEN_MS) return;
    if (judge(this.next, true, line) === 'filler') out.dropped += this.next;
    else out.words += this.next;
    this.clearNext();
  }
}
