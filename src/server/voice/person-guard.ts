/**
 * Keeps what our caller says about the person it works for true, while the call is on.
 *
 * On call_zhl3rruh02i6oiok (Dec 17, 2026) an insurer's rep couldn't verify a quote, and our caller
 * said "One sec, I'm gonna bring [the customer] on" as it handed off to its back office. A hand-off
 * carries no words: the back office read the call as it stood a moment before that line and asked the
 * customer a question instead, and the question held it for up to two minutes, so nothing rang
 * them. Told to say it was still waiting on them, the caller then answered the rep's "is this
 * [name]?" with "Yes" and "Yeah, this is [name]", against its instructions, and the rep hung up.
 *
 * So the caller's words are checked as they land. A sentence promising to bring the person on is
 * kept by the session if nothing rings them soon after (session.ts keepJoinPromise), and a sentence
 * answering to their name while they aren't on goes back to the caller to set straight at once.
 */

/**
 * Where a sentence ends: a full stop, an ellipsis, a question or exclamation mark, never a decimal
 * point, an initial or a title: "I'm Dana (Dee G.)'s assistant", "Dana Whitfield Jr.'s", "is this Mr.
 * Whitfield?".
 */
const END = /(?:(?<!(?:^|[^\p{L}])(?:\p{Lu}|Mr|Mrs|Ms|Dr|Jr|Sr|St|Prof))\.|[?!…。？！])[.?!…。？！]*(?!\d)/gu;
/** Their words while our caller is mid-sentence that don't end it: "Please" in the middle of an answer. */
const INTERJECTION_WORDS = 3;
/** A caller corrected this many times goes on without more. */
const MAX_CORRECTIONS = 3;

export type PersonSaid = { kind: 'claimed'; name: string } | { kind: 'join_promised' };

const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where a description starts rather than a name: dialer.ts's stand-ins "the account owner" and "the person you reached", "my boss". */
const DESCRIBES = /^(?:the|my|our|a|an|his|her|their|your)$/i;

/**
 * The ways a name is said: whole, and its first word ("Dana Whitfield", "Dana"). Only its own name's
 * words: "my boss Priya" is "Priya". A name typed in lowercase has no capitals to go by, so its words
 * of three letters or more stand in, unless it reads as a description ("the account owner"): a
 * name of "the" would take every "this is the..." for a claim.
 */
export function nameForms(names: string[]): string[] {
  const forms = new Set<string>();
  for (const own of names.map(ownWords).filter((w) => w.length)) {
    forms.add(own.join(' '));
    forms.add(own[0]);
  }
  return longestFirst(forms);
}

/** A name's own words, as nameForms reads them. */
function ownWords(name: string): string[] {
  const words = name.trim().split(/\s+/).map((w) => w.replace(/^[^\p{L}]+|[^\p{L}'’-]+$/gu, '')).filter(Boolean);
  const capitalized = words.filter((w) => /^\p{Lu}[\p{L}'’-]{2,}$/u.test(w));
  return capitalized.length ? capitalized : DESCRIBES.test(words[0] ?? '') ? [] : words.filter((w) => /^\p{L}[\p{L}'’-]{2,}$/u.test(w));
}

/** Last names, said only after a title ("is this Mr. Whitfield?"): alone, too many are words too. */
function surnames(names: string[]): string[] {
  return longestFirst(new Set(names.map(ownWords).filter((w) => w.length > 1).map((w) => w.at(-1)!)));
}

const longestFirst = (forms: Set<string>) => [...forms].sort((a, b) => b.length - a.length);

/**
 * The people the caller works for, without any it goes by itself: a call can give the caller a first
 * name (caller_name, the profile's assistant_name) or a company to call as, and one the owner shares
 * ("I'm Alex, Alex Rivera's assistant") is the caller's own to say.
 */
export function principalNames(names: (string | null | undefined)[], own: (string | null | undefined)[]): string[] {
  const mine = new Set(nameForms(own.filter((n): n is string => Boolean(n))).map((f) => f.toLowerCase()));
  return [...new Set(names.filter((n): n is string => Boolean(n)))].filter((n) => !nameForms([n]).some((f) => mine.has(f.toLowerCase())));
}

/**
 * Not the start of something of theirs: "Dana's assistant", "Dana van der Berg's assistant", "Dana
 * (Dee) Whitfield's AI assistant", "Danas AI assistant", all on one week's calls to Dec 17, 2026.
 */
const NOT_THEIRS = String.raw`(?![\p{L}'’])(?![^?!]{0,40}?(?:['’]s(?!\p{L})|\bassistant\b))`;
const APOS = `['’]?`;
/** A whole sentence that only says yes. */
const AFFIRM = new RegExp(String.raw`^[\s,]*(?:(?:yes|yeah|yep|yup|correct|speaking|that${APOS}s (?:me|right|correct|him|her)|it is|this is (?:he|she|him|her)|right|mm-?hm+|uh-?huh)[\s,.!]*)+$`, 'i');

function patterns(names: string[]) {
  const forms = nameForms(names);
  if (!forms.length) return null;
  const alternatives = (list: string[]) => `(?:${list.map((f) => esc(f).replace(/ /g, '\\s+')).join('|')})`;
  const name = alternatives(forms);
  const last = surnames(names);
  const titled = String.raw`(?:mr|ms|mrs|miss|dr)\.?\s+(${last.length ? `${name}|${alternatives(last)}` : name})`;
  const target = `(?:${name}|them|him|her)(?![\\p{L}'’])`;
  const lead = String.raw`(?:i${APOS}m (?:gonna|going to|about to)|i${APOS}ll|i will|let me|lemme|i${APOS}m)\s+(?:(?:just|quickly|now|go ahead and|going to go ahead and|try and|try to)\s+)*`;
  const verb = String.raw`(?:bring(?:ing)?|get(?:ting)?|put(?:ting)?|patch(?:ing)?|loop(?:ing)?|conferenc(?:e|ing)|add(?:ing)?)`;
  // Onto this call, not onto a schedule: "get her in for Tuesday" books a visit.
  const ontoCall = String.raw`(?:(?:on|onto|into|to) (?:the|this) (?:line|call|phone)|(?:on|in|through)(?: now| here| real quick)?(?=[\s,.!]*$)|on (?:now )?(?:to|so|and)\b|in on (?:the|this) call)`;
  return {
    name: new RegExp(name, 'iu'),
    claims: [
      new RegExp(String.raw`(?:^|[^\p{L}'’])(?:this is|i${APOS}m|i am|my name is|you${APOS}re (?:speaking|talking) (?:with|to)|you${APOS}ve got)\s+${name}${NOT_THEIRS}`, 'iu'),
      new RegExp(String.raw`^[\s,]*(?:(?:yes|yeah|yep|hi|hello)[\s,.!]+)?${name}\s+(?:speaking|here)[\s.!,]*$`, 'iu'),
    ],
    asks: new RegExp(String.raw`(?:^|[^\p{L}'’])(?:is (?:this|that|it)|am i (?:speaking|talking) (?:with|to)|are you|you are|you${APOS}re|i${APOS}m (?:speaking|talking) (?:with|to)|this is|(?:speaking|talking) (?:with|to))\s+(?:${titled}|(${name}))${NOT_THEIRS}`, 'iu'),
    joins: [
      new RegExp(String.raw`(?:^|[^\p{L}'’])${lead}${verb}\s+${target}(?:\s+\p{L}+)?\s+${ontoCall}`, 'iu'),
      new RegExp(String.raw`(?:^|[^\p{L}'’])${lead}${verb}\s+in\s+${target}`, 'iu'),
      new RegExp(String.raw`(?:^|[^\p{L}'’])${lead}(?:connect(?:ing)? you (?:with|to)|put(?:ting)? you through to)\s+${target}`, 'iu'),
    ],
  };
}

/** What the caller is told after answering to `name` while that person isn't on the call. */
export function notThem(name: string, ringing: boolean): string {
  return `You just answered as if you were ${name}. You are not ${name}, and ${name} is not on this call${ringing ? `; their phone is ringing to join` : ''}. Right now, in one short sentence, set it straight: you're not ${name}, you work for them${ringing ? `, and ${name} will be on in a moment` : ''}. Never answer to ${name}'s name again.`;
}

/** What the caller is told after promising to bring `name` on when nobody can ring them. */
export function joinNotPossible(name: string): string {
  return `You told them you'd bring ${name} onto the call, but ${name} can't be rung to join this call. Right now, in one short sentence, set it straight: ${name} can't join right now. Then carry on with whatever you can do without them, and never answer to ${name}'s name.`;
}

/**
 * Follows both sides of a call for what our caller says about `names`, the people it works for.
 * caller() takes each piece of the caller's transcript and returns what a sentence it has just
 * finished said about them; them() takes the other side's, for what they just asked.
 */
export class PersonGuard {
  private heard = '';
  private theirs = '';
  /** What they've said since our caller last spoke. */
  private interjection = '';
  /** The name they asked whether they're speaking with, held for the caller's next sentence. */
  private askedFor: string | null = null;
  private corrections = 0;
  private readonly p: ReturnType<typeof patterns>;

  constructor(names: string[]) {
    this.p = patterns(names);
  }

  them(delta: string): void {
    if (!this.p) return;
    this.theirs += delta;
    if (!this.heard.trim()) return;
    // Talked over for more than a word or two, our caller's unfinished sentence is cut off: what it
    // says next starts again, and a cut-off "Hi, I'm Dana" never reads as a claim.
    this.interjection += delta;
    if ((this.interjection.match(/\p{L}+(?:['’-]\p{L}+)*/gu) ?? []).length > INTERJECTION_WORDS) this.heard = '';
  }

  caller(delta: string): PersonSaid | null {
    if (!this.p) return null;
    // Their turn is over once the caller speaks: what it ended asking is what the caller answers.
    if (this.theirs) {
      const last = this.theirs.split(END).map((s) => s.trim()).filter(Boolean).pop() ?? '';
      const asked = this.p.asks.exec(last);
      this.askedFor = asked ? (asked[1] ?? asked[2]) : null;
      this.theirs = '';
    }
    // Picking up after their "Please", the sentence goes on: "Dana Whitfield's" / "assistant".
    if (this.interjection && /\S$/.test(this.heard) && /^\S/.test(delta)) this.heard += ' ';
    this.interjection = '';
    this.heard += delta;
    let said: PersonSaid | null = null;
    let from = 0;
    for (const m of this.heard.matchAll(END)) {
      const end = m.index + m[0].length;
      const found = this.judge(this.heard.slice(from, end).trim());
      if (found && said?.kind !== 'claimed') said = found;
      from = end;
    }
    this.heard = this.heard.slice(from);
    return said;
  }

  private judge(sentence: string): PersonSaid | null {
    const p = this.p!;
    const asked = this.askedFor;
    this.askedFor = null;
    if (!sentence) return null;
    const claimed = p.claims.map((re) => re.exec(sentence)).find(Boolean);
    if ((claimed || (asked && AFFIRM.test(sentence))) && this.corrections < MAX_CORRECTIONS) {
      this.corrections++;
      return { kind: 'claimed', name: asked ?? p.name.exec(claimed![0])![0] };
    }
    return p.joins.some((re) => promisedNow(sentence, re)) ? { kind: 'join_promised' } : null;
  }
}

/**
 * A promise to bring them on now, not once something else has happened: "and then I'll patch in
 * Dana to verify" to an airline's virtual agent, "I'm gonna get Dana on the line once you have his
 * info pulled up", and "I'll get Dana on the call as soon as I can" to a phone menu, where the back
 * office rang them 38 seconds later, once a person picked up (one week's calls to Dec 17, 2026).
 */
function promisedNow(sentence: string, re: RegExp): boolean {
  const m = re.exec(sentence);
  if (!m) return false;
  const before = sentence.slice(Math.max(0, m.index - 20), m.index);
  const after = sentence.slice(m.index + m[0].length, m.index + m[0].length + 30);
  return !/\b(?:then|once|when|after|if)\b[^.?!]*$/i.test(before) && !/^[^.?!]{0,10}?\b(?:once|when|after|if|as soon as)\b/i.test(after);
}
