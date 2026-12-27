/**
 * Catches our caller saying a number from its task with a digit missing, while the call is still on.
 *
 * GPT-Live drops digits when it reads a number aloud, most often a repeated digit or the last one.
 * On call_g6i3d5xx6h2vss6m (Nov 30) the brief said "Reservation 774722, case 08141703": our caller
 * said "seven seven four seven two" all four times it read the reservation, Amtrak's agent said it
 * was only five characters and never found the booking, and the user's agent spelling it out mid-call
 * didn't help. Across November about one reading in thirteen of a reference number lost a digit, more
 * of them the longer the number. The back office had every number right: the slip is in the speaking.
 *
 * So what the caller says is checked against the numbers it was given. A number it finishes saying
 * that is a digit or two off one of them, and can't be heard as one of them, is a misread: the
 * session has the caller say that number again, slowly, before the other side acts on the wrong one.
 * Replayed over two weeks of November calls, it caught a callback number left on a voicemail one
 * digit off, Delta claim and Medallion case numbers, a zip code, and the Amtrak reservation.
 *
 * What they read back is checked the same way. On call_goxumv6bf88oxd9z (Dec 25) our caller read a
 * 15-digit gift card number in pairs, turned its last three digits into "nineteen ninety-two", said
 * the same pairs again after both corrections, and the agent read back the 16 digits it heard: our
 * caller said "that's exactly right", and the card was never found. A number of ours they read back
 * a digit or two off now goes back to our caller to correct them.
 */
import { phoneDigitForms, phonesIn } from '../lib/phone';

/** A number as it was said or written: its digits, and whether it is finished (anything but more of it came after). */
export interface SpokenNumber {
  digits: string;
  closed: boolean;
}

/** One of our numbers, said wrong: by our caller, or by them reading it back. */
export interface Misread {
  said: string;
  number: string;
  by: 'caller' | 'them';
}

/** A number in a text, where it starts, and where "thirty seven" made one digit pair that could also be "thirty, seven". */
interface Run extends SpokenNumber {
  at: number;
  paired: number[];
}

const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const TEENS: Record<string, string> = { ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19' };
const TENS: Record<string, string> = { twenty: '2', thirty: '3', forty: '4', fifty: '5', sixty: '6', seventy: '7', eighty: '8', ninety: '9' };
const REPEATS: Record<string, number> = { double: 2, triple: 3 };
/** "Seven hundred" is a quantity, not digits: a number with one of these in it is never ours to check. */
const SCALES = new Set(['hundred', 'thousand', 'million', 'billion']);
const DIGIT_WORDS = new Set([...UNITS, 'oh', 'o', ...Object.keys(REPEATS), ...Object.keys(TEENS), ...Object.keys(TENS)]);

/** Numbers we were given are this long or longer: shorter ones are times, prices and counts. */
const MIN_NUMBER = 5;
/** A number said with fewer digits than this is too short to be a misread: "2290 Third Street" said for the 22903 of "2290 3rd St". */
const MIN_SAID = 5;
/** A caller that keeps misreading a number gets this many corrections for it, then the call goes on. */
const MAX_CORRECTIONS = 2;
/** Their words in the middle of a number our caller is reading that don't end it, digits aside. */
const INTERJECTION_WORDS = 3;
/** How much of what they said is kept, to know a number they gave us when our caller reads it back. */
const THEIRS_KEPT = 4_000;
/** "The last six are three four zero two zero three": the end of a number, read on purpose. */
const ONLY_THE_END = /\b(last|ending|ends)\b[^.?!]{0,30}$/i;

/**
 * The numbers in `text`, each digit said once ("seven seven four"), in groups ("twenty three, zero
 * two"), doubled ("double four"), or as numerals. Spaces, hyphens and "dash" go inside a number;
 * a comma does when it's speech (a pause), and ends one when it's writing ("Nov 19, 2026"). So does
 * an opening bracket in writing, where it starts an aside: "BBY01-807722229915 (one card)" is an
 * order number and a count, not a number ending in 1. Any other word or a full stop ends a number.
 */
function readNumbers(text: string, from: 'speech' | 'writing'): Run[] {
  const found: Run[] = [];
  let digits = '';
  let at = 0;
  let paired: number[] = [];
  let quantity = false;
  let repeat = 1;
  // "Twenty" waiting to see whether "six" comes next.
  let tens = false;
  const end = (closed: boolean) => {
    if (digits && !quantity) found.push({ digits, closed, at, paired });
    digits = '';
    paired = [];
    quantity = false;
    repeat = 1;
    tens = false;
  };
  const add = (d: string, index: number) => {
    if (!digits) at = index;
    digits += d;
  };
  // "3rd", "20th" and "5pm" are words: an address's "2290 3rd St" is no number 22903.
  for (const m of text.matchAll(/(\d+)(?![\p{L}\d])|(\d*\p{L}+(?:['’]\p{L}+)*)|([.?!;:/…])|(,)|(\s+|[-–—])|([([{])|[^]/gu)) {
    const [, numeral, word, stop, comma, space, bracket] = m;
    if (numeral) {
      add(numeral.length === 1 ? numeral.repeat(repeat) : numeral, m.index);
      repeat = 1;
      tens = false;
    } else if (word) {
      const w = word.toLowerCase();
      const unit = UNITS.indexOf(w);
      // "Oh" is a zero inside a number ("five oh three"), and an "oh" starting a sentence is just that.
      const oh = (w === 'oh' || w === 'o') && (digits !== '' || repeat > 1);
      const afterTens = tens;
      tens = false;
      if (unit > 0 && afterTens) {
        paired.push(digits.length - 2);
        digits = digits.slice(0, -1) + unit;
      } else if (unit >= 0 || oh) {
        add(String(Math.max(unit, 0)).repeat(repeat), m.index);
        repeat = 1;
      } else if (TEENS[w]) add(TEENS[w], m.index);
      else if (TENS[w]) {
        add(`${TENS[w]}0`, m.index);
        tens = true;
      } else if (REPEATS[w]) repeat = REPEATS[w];
      else if (SCALES.has(w)) quantity = true;
      else if (w !== 'dash' && w !== 'hyphen') end(true);
    } else if (stop || ((comma || bracket) && from === 'writing')) end(true);
    else if (!space) tens = false;
  }
  end(false);
  return found;
}

/**
 * Every way a run can be heard: "eight thirty seven" is 837 or 8307, so a pair of tens and a unit
 * goes either way. The phone number 830-779-8333 came out "eight thirty seven seven nine eight three three three".
 */
function hearings({ digits, paired }: Run): string[] {
  let all = [digits];
  // From the last pair back, so each split leaves the earlier ones where they were.
  for (const i of paired.slice(-4).reverse()) all = all.flatMap((d) => [d, `${d.slice(0, i + 1)}0${d.slice(i + 1)}`]);
  return all;
}

/** The numbers in what our caller said, finished or not. */
export function spokenNumbers(text: string): SpokenNumber[] {
  return readNumbers(text, 'speech').map(({ digits, closed }) => ({ digits, closed }));
}

/**
 * The numbers a call's caller may read out: those in its task and facts, as numerals ("774722"),
 * spaced or grouped ("(415) 555-0123") or in words, and each phone number it was given or that is
 * written there with its country code, with and without the code.
 */
export function numbersToRead(texts: (string | null | undefined)[], phones: string[]): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const run of readNumbers(text, 'writing')) for (const digits of hearings(run)) if (digits.length >= MIN_NUMBER) found.add(digits);
    // Two numbers written side by side ("774722 08141703") read as one; each still counts alone.
    for (const digits of text.match(/\d+/g) ?? []) if (digits.length >= MIN_NUMBER) found.add(digits);
    // A phone number written with its country code is read at home without it: "+1914…" goes out
    // as "nine one four…", which is right, not the eleven digits with one missing.
    for (const phone of phonesIn(text)) for (const digits of phoneDigitForms(phone)) found.add(digits);
  }
  for (const phone of phones) for (const digits of phoneDigitForms(phone)) found.add(digits);
  return [...found];
}

/** Digits in groups of three or four, the way people read a number to someone writing it down: 774722 is 774, 722. */
export function digitGroups(digits: string): string[] {
  const groups: string[] = [];
  let rest = digits;
  if (rest.length > 5) {
    const fours = [0, 1, 2][rest.length % 3];
    while (rest.length > fours * 4) {
      groups.push(rest.slice(0, 3));
      rest = rest.slice(3);
    }
    while (rest.length > 4) {
      groups.push(rest.slice(0, 4));
      rest = rest.slice(4);
    }
  }
  if (rest) groups.push(rest);
  return groups;
}

/** Digits as words in those groups: "seven seven four, seven two two". */
export function spokenDigits(digits: string): string {
  return digitGroups(digits)
    .map((g) => [...g].map((d) => UNITS[Number(d)]).join(' '))
    .join(', ');
}

/** What the caller is told when it misreads `number`: say it again, now, in groups it reads without dropping a digit. */
export function correction(number: string): string {
  const said = spokenDigits(number);
  return `You just said the number ${said} with a digit missing or wrong. Say it again now, slowly, every digit, in these groups: "Sorry, let me say that again: ${said}." If they have already read it back to you right, go on instead.`;
}

/** What the caller is told when they read `number` back wrong: tell them, and give it again in groups. */
export function readBackCorrection(number: string): string {
  const said = spokenDigits(number);
  return `They just read your number ${said} back with a digit missing, extra or wrong. Don't confirm it: tell them now, before they go on with it, and give it again slowly, every digit, in these groups: "Sorry, that's not quite it. It's ${said}." If what they read back was right, or was a new number of their own, go on instead.`;
}

/** Edits (a digit dropped, added or changed) between two numbers. */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** How far off a reading can be and still be that number misread: one digit for a short number, two for a long one. */
const slack = (number: string) => (number.length <= 6 ? 1 : 2);

/** How many words in `text` aren't digits: more than a few, and it's someone's turn rather than an "mm-hmm". */
const otherWords = (text: string) => (text.match(/\p{L}+(?:['’-]\p{L}+)*/gu) ?? []).filter((w) => !DIGIT_WORDS.has(w.toLowerCase())).length;

/**
 * Follows our caller's words through a call. caller() takes each piece of its transcript as it
 * comes and returns the misreads among the numbers it finished saying; them() takes theirs, and
 * returns the numbers of ours they read back wrong.
 */
export class NumberGuard {
  /** Our caller's words since they last took a turn. */
  private heard = '';
  /** How many numbers in `heard` have been judged. */
  private judged = 0;
  /** What they've said since our caller last spoke. */
  private interjection = '';
  private theirs = '';
  private corrections = new Map<string, number>();
  /** What they've said since our caller last took a turn, to check a number of ours they read back. */
  private reading = '';
  /** How many numbers in `reading` have been judged. */
  private readJudged = 0;
  /** Our caller's words since they last spoke: an "mm-hmm" doesn't end their turn. */
  private ours = '';
  private readCorrections = new Map<string, number>();

  private readonly numbers: string[];

  constructor(numbers: string[]) {
    this.numbers = [...numbers];
  }

  /** More numbers to check, from a task brought up mid-call (session.ts openTask). */
  learn(more: string[]): void {
    this.numbers.push(...more);
  }

  caller(delta: string): Misread[] {
    if (!this.numbers.length) return [];
    const readBack = this.theirTurnOver(delta);
    // Their "mm-hmm" in the middle of a number doesn't end it: the number picks up where it left off.
    if (this.interjection && /\S$/.test(this.heard) && /^\S/.test(delta)) this.heard += ' ';
    this.interjection = '';
    this.heard += delta;
    // The last word may still be coming ("sev" before "en"), and with it the end of a number.
    const finished = readNumbers(this.heard.replace(/[\p{L}\d'’]+$/u, ''), 'speech').filter((n) => n.closed);
    const fresh = finished.slice(this.judged);
    this.judged = finished.length;
    return [...readBack, ...fresh.flatMap((run) => this.judge(run))];
  }

  /**
   * People say "mm-hmm" or "number", or write a number down saying its digits back, while our
   * caller reads it: "(six" / "number" / "two nine) (two five two) (four two nine seven)" was all one
   * phone number, read right. So the number our caller was in the middle of ends when they've said
   * more than a few words that aren't digits: then it's their turn. A number cut off by their turn
   * was never finished, so it isn't judged: an automated line talking over our caller as it read a
   * phone number out left half of one.
   */
  them(delta: string): Misread[] {
    if (!this.numbers.length) return [];
    this.theirs = (this.theirs + delta).slice(-THEIRS_KEPT);
    if (this.heard) {
      this.interjection += delta;
      if (otherWords(this.interjection) > INTERJECTION_WORDS) {
        this.heard = '';
        this.judged = 0;
      }
    }
    return this.readBack(delta);
  }

  /** Their words, checked for a number of ours they finished reading back. */
  private readBack(delta: string): Misread[] {
    if (this.ours && /\S$/.test(this.reading) && /^\S/.test(delta)) this.reading += ' ';
    this.ours = '';
    this.reading += delta;
    const finished = readNumbers(this.reading.replace(/[\p{L}\d'’]+$/u, ''), 'speech').filter((n) => n.closed);
    const fresh = finished.slice(this.readJudged);
    this.readJudged = finished.length;
    const misread = fresh.flatMap((run) => this.judgeReadBack(run));
    // No number goes past a full stop, and every one before their last is judged: keep what's after it.
    const stop = this.reading.search(/[.?!…][^.?!…]*$/);
    if (stop >= 0) {
      this.reading = this.reading.slice(stop + 1);
      this.readJudged = readNumbers(this.reading.replace(/[\p{L}\d'’]+$/u, ''), 'speech').filter((n) => n.closed).length;
    }
    return misread;
  }

  /** Our caller taking a turn ends theirs: a number they were reading back with nothing after it is finished. */
  private theirTurnOver(delta: string): Misread[] {
    if (!this.reading) return [];
    this.ours += delta;
    if (otherWords(this.ours) <= INTERJECTION_WORDS) return [];
    const last = readNumbers(this.reading, 'speech').slice(this.readJudged);
    this.reading = '';
    this.readJudged = 0;
    return last.flatMap((run) => this.judgeReadBack(run));
  }

  private judge(run: Run): Misread[] {
    const heard = hearings(run);
    // Read right, perhaps run together with what came next ("774722, two adults").
    if (run.digits.length < MIN_SAID || heard.some((d) => this.numbers.some((n) => d.includes(n)))) return [];
    const near = this.nearest(heard);
    if (!near || this.gaveUs(heard) || this.onlyTheEnd(run, heard)) return [];
    const times = this.corrections.get(near) ?? 0;
    if (times >= MAX_CORRECTIONS) return [];
    this.corrections.set(near, times + 1);
    return [{ said: run.digits, number: near, by: 'caller' }];
  }

  /**
   * A number they read back a digit or two off one of ours. Only part of one is no misread: they
   * read the last few digits, or paused and the transcript put a full stop in the middle of it.
   */
  private judgeReadBack(run: Run): Misread[] {
    const heard = hearings(run);
    if (run.digits.length < MIN_SAID || heard.some((d) => this.numbers.some((n) => d.includes(n) || n.includes(d)))) return [];
    const near = this.nearest(heard);
    if (!near) return [];
    const times = this.readCorrections.get(near) ?? 0;
    if (times >= MAX_CORRECTIONS) return [];
    this.readCorrections.set(near, times + 1);
    return [{ said: run.digits, number: near, by: 'them' }];
  }

  /** The number of ours a reading is closest to, if it's near enough to be that number misread. */
  private nearest(heard: string[]): string | undefined {
    return this.numbers
      .flatMap((number) => heard.map((d) => ({ number, off: distance(d, number) })))
      .filter(({ number, off }) => off <= slack(number))
      .sort((a, b) => a.off - b.off)[0]?.number;
  }

  /** A number they said (a new case number one off ours) that our caller is reading back. */
  private gaveUs(heard: string[]): boolean {
    const theirs = readNumbers(this.theirs, 'speech').flatMap(hearings);
    return heard.some((d) => theirs.some((t) => t.includes(d)));
  }

  /** "The last six are …": the end of one of our numbers, on purpose. */
  private onlyTheEnd(run: Run, heard: string[]): boolean {
    return ONLY_THE_END.test(this.heard.slice(0, run.at)) && heard.some((d) => this.numbers.some((n) => n.endsWith(d)));
  }
}
