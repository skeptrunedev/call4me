/**
 * Catches our caller saying the same sentence again, while the call is still on.
 *
 * On call_7aiv326ixq6ag3f5 (Dec 2, 2026) the user's agent gave the caller one line for any other
 * question: "if he asks anything else, say the details are in Jira RAP-3240. Don't change anything."
 * Asked to search now, then whether it couldn't read him the ticket, then told he'd heard that, the
 * caller said "Οι λεπτομέρειες είναι στο Jira RAP-3240." four times word for word, and the user
 * wrote that it looped. A rule against it under the task (prompt.ts SCRIPTED_LINE_RULE) got the
 * caller to say what it can't do, but on staging it still came back to the line, three and four
 * times a call: a task's own wording, said in its own words, outweighs a rule about saying things.
 *
 * So what the caller says is checked against what it said before. A sentence it finishes that it
 * has said already, whole or inside a longer one ("αυτά είχα να μεταφέρω" tagged onto each answer),
 * goes back to it as a quiet note before its next turn: they heard it.
 */

/** Where a sentence ends: a full stop, an ellipsis, a question or exclamation mark (Greek asks with ";"), never a decimal point. */
const END = /[.?!;;·…。？！]+(?!\d)/gu;
/** Letters and digits only, lowercase and without accents: "Οι λεπ" + "τομέρειες" is "οιλεπτομερειες". */
const bare = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
/** A sentence this short is said again as a matter of course: "sure, no problem", "thank you so much", a menu's "representative". */
const MIN_CHARS = 16;
/**
 * Digits said as words in the languages calls are made in, and the words of spelling something out
 * ("N as in November", "at gmail dot com"). A sentence mostly of these, numerals and spelled letters
 * ("seven seven four seven two", "C-H-E-R-I-F at gmail dot com") is a number or a spelling read out,
 * which they may well ask for again, and again: never judged.
 */
const READ_OUT_WORDS = new Set(
  [
    'zero oh one two three four five six seven eight nine double triple',
    'cero uno dos tres cuatro cinco seis siete ocho nueve',
    'duas três quatro sete oito nove',
    'zéro deux trois quatre cinq sept huit neuf',
    'due tre quattro cinque sei sette otto',
    'null eins zwei drei vier fünf sechs sieben acht neun nul een twee drie vijf zes zeven negen',
    'μηδέν ένα δύο τρία τέσσερα πέντε έξι επτά εφτά οκτώ οχτώ εννέα εννιά',
    'as in like for at dot com underscore dash hyphen arroba punto ponto',
    'alpha alfa bravo charlie delta echo foxtrot golf hotel india juliet juliett kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu',
  ].flatMap((words) => words.split(' ').map((w) => bare(w))),
);
/** A word of a number or a spelling: a numeral ("RAP-3240" has one), a letter, letters spelled with hyphens ("S-T-E-P"), or a read-out word. */
const readOut = (word: string) => /\d/.test(word) || word.split('-').filter(Boolean).every((part) => /^\p{L}$/u.test(part)) || READ_OUT_WORDS.has(bare(word));
/** Most of the sentence is read out. */
const readingOut = (sentence: string) => {
  const words = sentence.split(/[\s,]+/).map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}-]+$/gu, '')).filter(Boolean);
  return words.filter(readOut).length * 2 >= words.length;
};
/** Sentences remembered: a call's worth. */
const KEPT = 200;
/** A caller told this many times goes on without more notes. */
const MAX_NOTES = 3;

/** What the session tells our caller after it said `line` a second time. */
export function heardTwice(line: string): string {
  return `You've now said "${line}" twice. If they asked you to say it again, that's fine, and so is saying it to someone new on the line. Otherwise they heard it: don't say it again or tag it onto your answers. Answer what they actually asked, in your own words, and if it's something you can't do, say so plainly.`;
}

/**
 * Follows our caller's words through a call. caller() takes each piece of its transcript as it
 * comes and returns a sentence it has just said a second time, quoted as it first said it.
 */
export class RepeatGuard {
  /** Our caller's words since the last sentence it finished. */
  private heard = '';
  private said: { sentence: string; key: string }[] = [];
  /** The lines the caller has been told about. */
  private told = new Set<string>();

  caller(delta: string): string | null {
    // A sentence goes on across their words: "Οι λεπ" / (them) / "τομέρειες είναι...".
    this.heard += delta;
    let repeated: string | null = null;
    let from = 0;
    for (const m of this.heard.matchAll(END)) {
      const end = m.index + m[0].length;
      const found = this.judge(this.heard.slice(from, end).trim());
      repeated ??= found;
      from = end;
    }
    this.heard = this.heard.slice(from);
    return repeated;
  }

  private judge(said: string): string | null {
    // "[mouth noise]": the transcriber's, not words said.
    const sentence = said.replace(/\[[^\]]*\]/g, '').trim();
    const key = bare(sentence);
    if (key.length < MIN_CHARS || readingOut(sentence)) return null;
    const earlier = this.said.find((p) => p.key.includes(key) || key.includes(p.key));
    this.said.push({ sentence, key });
    if (this.said.length > KEPT) this.said.shift();
    if (!earlier) return null;
    // The line is the shorter of the two: the one tagged onto a longer answer.
    const line = earlier.key.length <= key.length ? earlier : { sentence, key };
    if (this.told.has(line.key) || this.told.size >= MAX_NOTES) return null;
    this.told.add(line.key);
    return line.sentence;
  }
}
