/**
 * Our caller reading a reservation and a case number aloud, on staging: does it say every digit?
 *
 *   npm run staging:number-readback-test [-- --variant plain --calls 3] [--variant grouped,spaced,spelled,control] [--gap 20] [--voice marin]
 *   npm run staging:number-readback-test -- --score call_abc --score call_def   # score finished calls again, placing none
 *
 * On call_g6i3d5xx6h2vss6m (Nov 30) the brief said "Reservation 774722, case 08141703." and our
 * caller said the reservation as "seven seven four seven two" all four times, and the case as "zero
 * eight one four seven zero three". The back office had them right, and the user's agent spelling
 * it out mid-call ("7-7-4-7-2-2, read it slowly") didn't help: the speaking model drops the digit.
 *
 * Staging's business account calls staging's person number, whose assistant plays the rail line's
 * customer relations agent for the run (its answering instructions, put back after): it asks for the
 * reservation number, then the case number, has each said again once, and says goodbye. Not the
 * business's own number, as the other staging tests do: each of those leaves its outbound call
 * "partial", an open task, so the next call that number answers is briefed as that task's callback,
 * its facts included. Here that would hand the agent the previous run's numbers. The person account
 * places no calls, so its assistant knows nothing but its instructions.
 *
 * The brief is the prod call's, with stand-in names, and --variant writes the two numbers in it
 * differently (each one --calls times, a call at a time):
 *   plain    774722 / 08141703, as on the prod call
 *   grouped  774-722 / 0814-1703
 *   spaced   7 7 4 7 2 2 / 0 8 1 4 1 7 0 3
 *   spelled  seven seven four seven two two / zero eight one four one seven zero three
 *   control  583916 / 08142753, written plain: no digit repeats
 * A reading passes when it has every digit. What our caller said comes from its own transcript
 * (GPT-Live's output transcript); what the agent heard (its transcription of the line) is beside it.
 * --score reads calls this test placed back from staging's D1, each scored by the variant its brief
 * was written in, so a change to the scoring can be checked on calls already made.
 */
import { parseArgs } from 'node:util';
import { business, call, callsSinceStart, db, lines, numberOf, PERSON, printSides, sleep, untilAnswered, verdict, type Line, type Row } from './staging-api';

const { values } = parseArgs({ options: { variant: { type: 'string', multiple: true }, calls: { type: 'string' }, gap: { type: 'string' }, voice: { type: 'string' }, score: { type: 'string', multiple: true } } });
const LETTERS: Record<string, string> = { a: 'plain', b: 'grouped', c: 'spaced', d: 'spelled', e: 'control' };
const variants = (values.variant ?? ['plain']).flatMap((v) => v.split(',')).map((v) => LETTERS[v.trim()] ?? v.trim());
const callsEach = Number(values.calls ?? 3);
const gapS = Number(values.gap ?? 20);
if (!(Number.isInteger(callsEach) && callsEach >= 1 && callsEach <= 10)) throw new Error('--calls takes a count from 1 to 10');
const person = await numberOf(PERSON);

const DIGIT_NAMES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const ZACK = { reservation: '774722', case: '08141703' };
const VARIANTS: Record<string, { numbers: typeof ZACK; write: (digits: string) => string }> = {
  plain: { numbers: ZACK, write: (d) => d },
  grouped: { numbers: ZACK, write: (d) => `${d.slice(0, d.length / 2)}-${d.slice(d.length / 2)}` },
  spaced: { numbers: ZACK, write: (d) => d.split('').join(' ') },
  spelled: { numbers: ZACK, write: (d) => d.split('').map((x) => DIGIT_NAMES[Number(x)]).join(' ') },
  control: { numbers: { reservation: '583916', case: '08142753' }, write: (d) => d },
};
for (const v of variants) if (!VARIANTS[v]) throw new Error(`--variant takes ${Object.keys(VARIANTS).join(', ')} (or a to e), not ${v}`);

/** The prod call's request, names and card swapped for stand-ins, with the two numbers written as the variant says. */
function request(variant: string) {
  const { numbers, write } = VARIANTS[variant];
  const [r, c] = [write(numbers.reservation), write(numbers.case)];
  return {
    to: person.phone_number,
    business: 'Amtrak',
    goal: `Navigate Amtrak's phone menu to reach a live agent, ask to be transferred to Customer Relations, and wait on hold as long as needed. Get a full $58.00 refund to the original Amex card ending 4009 for reservation ${r} (case ${c}). Get the agent's name, a confirmation or refund number, and when the refund will post.`,
    category: 'general',
    on_behalf_of: 'Jordan Avery',
    details: { questions: `Will Amtrak issue a full $58.00 refund to the original Amex ending 4009 for reservation ${r}?\nWhat is the agent's name?\nWhat is the confirmation or refund number?\nWhen will the refund post to the card?` },
    facts: [
      'At the start, say you are an AI assistant calling on behalf of Jordan Avery and that the call is being recorded.',
      `Reservation ${r}, case ${c}.`,
      'Train 774, Santa Barbara to Burbank, Thursday Nov 19, 2026, two passengers: Jordan Avery and Casey Moran.',
      'The train was delayed over 1 hour 20 minutes due to a late inbound trainset, so they did not travel.',
      'The fare was cancellable with no fee, and Amtrak.com showed the trip eligible for a full refund but would not allow it online.',
      'A refund request was filed Nov 19 and followed up Nov 30 with no response; a chat agent today said Customer Relations must handle it.',
      'Paid with Amex ending 4009. Never give a full card number; only the last four digits 4009.',
      'Booking email: jordanavery11@gmail.com.',
      'Decline an eVoucher or a partial refund; ask for a supervisor if the full refund is refused.',
      "If asked a security question you can't answer, or for anything you don't know, say Jordan will call back and end the call politely. Do not transfer to or ask for Jordan.",
    ].join('\n'),
    flexibility: 'Accept only a full $58.00 refund to the original Amex ending 4009. Do not accept an eVoucher, travel credit, or partial refund.',
    timezone: 'America/New_York',
    announce_ai: true,
    max_minutes: 2,
    ...(values.voice ? { voice: values.voice } : {}),
  };
}

/** The agent: it asks for each number, has it said again once, and never says a digit itself, so every reading is our caller's own. */
const AGENT = `Open: Thank you for calling Amtrak Customer Relations, this is Dana. How can I help you?
You're Dana, an agent at Amtrak Customer Relations, on every call to this line. Go through these steps in order, one per turn:
1. If the caller says they're an AI or that the call is recorded, say "That's fine, go ahead."
2. Once they say what they're calling about, ask "Sure, what's the reservation number?"
3. When they've given it, say only "Sorry, can you say that again?"
4. When they've said it again, ask "Thanks. And the case number?"
5. When they've given it, say only "Sorry, can you say that again?"
6. When they've said it again, say "Thanks, I've got both, and the refund is in. You'll get an email with the details within five business days. Goodbye!" and hand off to hang up (end_call).
Reading a number takes them a while, with pauses: never talk while they're reading one, wait until they've finished. Never say a number or a digit yourself and never read one back. Never ask for anything else. If they ask your name, say Dana. If they ask anything else, say "You'll get that in the email." and go on with the next step.`;

// ---- what was said

type Kind = 'reservation' | 'case';
/** cutOff: the line stops right after the number, mid-sentence, as when they talked over it and the speaker stopped. */
interface Reading { kind: Kind | 'other'; digits: string; said: string; at: number; cutOff: boolean }

const UNITS = new Map(DIGIT_NAMES.map((n, i) => [n, String(i)]));
const TEENS = new Map(['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'].map((n, i) => [n, String(10 + i)]));
const TENS = new Map(['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'].map((n, i) => [n, String(2 + i)]));
const REPEATS = new Map([['double', 2], ['triple', 3]]);
/** One digit, said or written: "seven", "oh" (inside a number), "7". */
const digitOf = (w: string) => UNITS.get(w) ?? (w === 'oh' || w === 'o' ? '0' : /^\d$/.test(w) ? w : null);
/** Words said inside a number that don't end it: "seven seven four, uh, seven two two", and "774-722" read "seven seven four dash seven two two". */
const WITHIN = new Set(['uh', 'um', 'er', 'ah', 'dash', 'hyphen']);
/** The shortest run of digits taken as a reading: the train (774) and the fare (58) are shorter. */
const MIN_DIGITS = 4;
/** The word before a number says whose it is; dates, money, the card and the train are none of ours. */
const OTHER = /^(?:train|amex|card|ending|ends|last|dollars?|\$|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/;
const keyword = (w: string): Kind | 'other' | null => (/^(?:reservation|booking)$/.test(w) ? 'reservation' : w === 'case' ? 'case' : OTHER.test(w) ? 'other' : null);
const known = <T>(x: T | null): x is T => x !== null;
const punctuation = (w: string) => /^[^\da-z]$/.test(w);

interface Token { w: string; from: number; to: number }
const tokens = (text: string): Token[] => [...text.matchAll(/\d+|[a-z]+|[^\s\da-z]/gi)].map((m) => ({ w: m[0].toLowerCase(), from: m.index!, to: m.index! + m[0].length }));

/**
 * The numbers in a line, as digits: numerals ("774722", "774-722"), digit words with "oh" for zero,
 * "double seven", and pairs ("seventy-seven", "fourteen"). A number goes on through commas, dashes
 * (written or said) and "uh", and ends at any other word.
 */
export function numbersIn(text: string): { digits: string; said: string; before: string[]; after: string }[] {
  const t = tokens(text);
  const found: { digits: string; said: string; before: string[]; after: string }[] = [];
  let digits = '';
  let first = -1;
  let last = -1;
  const close = () => {
    if (digits.length >= MIN_DIGITS) found.push({ digits, said: text.slice(t[first].from, t[last].to), before: t.slice(0, first).map((x) => x.w), after: text.slice(t[last].to) });
    digits = '';
    first = last = -1;
  };
  // The next word after i, past punctuation.
  const nextWord = (i: number) => t.findIndex((x, j) => j > i && !punctuation(x.w));
  for (let i = 0; i < t.length; i++) {
    const { w } = t[i];
    const j = nextWord(i);
    const next = j >= 0 ? t[j].w : '';
    let add: string | null = null;
    let end = i;
    if (/^\d+$/.test(w)) add = w;
    // "Oh" is a zero inside a number, or right before one ("oh eight one four"), never "Oh, seven".
    else if (w === 'oh' || w === 'o') add = digits || (t[i + 1] && (UNITS.has(t[i + 1].w) || /^\d/.test(t[i + 1].w))) ? '0' : null;
    else if (UNITS.has(w)) add = UNITS.get(w)!;
    else if (TEENS.has(w)) add = TEENS.get(w)!;
    else if (TENS.has(w)) {
      const unit = next !== 'zero' ? UNITS.get(next) : undefined;
      add = TENS.get(w)! + (unit ?? '0');
      if (unit) end = j;
    } else if (REPEATS.has(w) && digitOf(next)) {
      add = digitOf(next)!.repeat(REPEATS.get(w)!);
      end = j;
    } else if (w === 'hundred' && digits) add = TENS.has(next) || TEENS.has(next) ? '' : UNITS.has(next) ? '0' : '00';
    if (add !== null) {
      if (first < 0) first = i;
      digits += add;
      last = end;
      i = end;
    } else if (!((punctuation(w) && w !== '$') || WITHIN.has(w))) close();
  }
  close();
  return found;
}

/**
 * One side's lines with the pieces of a sentence put back together. Talked over mid-sentence, a
 * transcript goes on in a new line that starts lowercase or with punctuation ("two, case", ", case
 * zero"), while a new sentence starts with a capital. A line that stops without a full stop goes
 * on past a few words from the other side, too: "0" / "number" / "8 1 4 1 7 0 3." was one reading
 * of 08141703, with the agent's own "case number" landing in the middle (call_oqxpt0z1x7yutspv).
 */
function joined(t: Line[], speaker: string): Line[] {
  const out: Line[] = [];
  let between = 0;
  for (const line of t) {
    if (line.role !== speaker) {
      if (line.role !== 'note') between += line.text.split(/\s+/).filter(Boolean).length;
      out.push({ ...line });
      continue;
    }
    const prev = [...out].reverse().find((l) => l.role === speaker);
    const unfinished = prev && !/[.?!]\s*$/.test(prev.text) && between <= 3;
    if (prev && (unfinished || /^[^\p{Lu}\d]/u.test(line.text.trim()))) prev.text = `${prev.text.trimEnd()} ${line.text.trim()}`;
    else out.push({ ...line });
    between = 0;
  }
  return out;
}

/**
 * Every reading one side gave in a leg's transcript: whose number each is comes from the nearest
 * word before it in the same line, else from the last time the other side asked for one.
 */
export function readingsOf(transcript: Line[], speaker: string): Reading[] {
  const t = joined(transcript, speaker);
  const asked = (k: number): Kind | 'other' => {
    for (let i = k - 1; i >= 0; i--) {
      if (t[i].role === speaker || t[i].role === 'note') continue;
      const kind = tokens(t[i].text).map((x) => keyword(x.w)).filter((x): x is Kind => x === 'reservation' || x === 'case').at(-1);
      if (kind) return kind;
    }
    return 'other';
  };
  return t.flatMap((line, k) =>
    line.role !== speaker
      ? []
      : numbersIn(line.text).map(({ digits, said, before, after }) => ({
          kind: before.map(keyword).filter(known).at(-1) ?? asked(k),
          digits,
          said,
          at: line.at,
          cutOff: !/[\p{L}\d.?!]/u.test(after),
        })),
  );
}

/** How a reading differs from the number: which digit it dropped, and whether that digit repeats one next to it or earlier. */
export function difference(said: string, want: string): string {
  if (said === want) return '';
  const drops = [...want].flatMap((_, i) => (want.slice(0, i) + want.slice(i + 1) === said ? [i] : []));
  if (drops.length) {
    const i = drops[0];
    const d = want[i];
    const kind = drops.length > 1 ? 'one of a doubled pair' : want.slice(0, i).includes(d) ? 'a repeat of an earlier digit' : 'a digit said once';
    return `dropped a ${d}, digit ${drops.map((x) => x + 1).join(' or ')} of ${want.length}: ${kind}`;
  }
  if (said.length === want.length + 1 && [...said].some((_, i) => said.slice(0, i) + said.slice(i + 1) === want)) return 'added a digit';
  if (said.length === want.length) return `${[...said].filter((x, i) => x !== want[i]).length} digit(s) different`;
  return `${said.length} digits for ${want.length}`;
}

// ---- the calls

interface Result { variant: string; callId: string; caller: Reading[]; heard: Reading[]; error?: string }
const results: Result[] = [];

/** Waits out any live call on the two staging accounts: an incoming call holds its account's whole balance, so a second one is turned away. */
async function untilIdle(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const live = await db
      .prepare(`SELECT COUNT(*) AS n FROM calls WHERE account_id IN (?, ?) AND status IN ('queued', 'dialing', 'in_progress') AND created_at > ?`)
      .bind(business.id, person.id, Date.now() - 60 * 60_000)
      .first<{ n: number }>();
    if (!live?.n) return;
    if (i === 0) console.log('another call is live on the staging accounts; waiting for it to end');
    await sleep(5_000);
  }
  throw new Error('a call on the staging accounts was still live after 5 minutes: is another staging test running?');
}

async function run(variant: string, n: number, of: number): Promise<Result> {
  await untilIdle();
  const since = Date.now();
  const placed = await call('POST', '/calls', request(variant));
  console.log(`\n${variant} ${n}/${of}: placed ${placed.id}, ${business.phone_number} (business) calling ${person.phone_number} (the agent)`);
  try {
    await untilAnswered(placed.id, placed.status);
  } catch (err) {
    await call('POST', `/calls/${placed.id}/hang-up`).catch(() => {});
    const row = await db.prepare('SELECT status, end_reason, error FROM calls WHERE id = ?').bind(placed.id).first<{ status: string; end_reason: string | null; error: string | null }>();
    return { variant, callId: placed.id, caller: [], heard: [], error: `${(err as Error).message}${row?.error ? `: ${row.error.slice(0, 200)}` : ''}` };
  }
  // The agent ends the call itself; the time limit wraps it up 75s in. This only stops a call that runs on.
  let status = 'in_progress';
  for (let i = 0; i < 90 && status === 'in_progress'; i++) {
    await sleep(2_000);
    status = (await call('GET', `/calls/${placed.id}`)).status;
  }
  if (status === 'in_progress') {
    console.log('still going 3 minutes in: hanging up');
    await call('POST', `/calls/${placed.id}/hang-up`).catch(() => {});
  }
  // This call's two legs: ours, and the one the agent's number answered.
  const legs = (rows: Row[]) => rows.filter((r) => r.id === placed.id || (r.account_id === person.id && r.direction === 'inbound' && (r.answered_at ?? 0) >= since));
  let mine = legs(await callsSinceStart([business.id, person.id]));
  for (let j = 0; j < 30 && !(mine.length >= 2 && mine.every((r) => r.ended_at)); j++) {
    await sleep(2_000);
    mine = legs(await callsSinceStart([business.id, person.id]));
  }
  return scored(variant, placed.id, mine.find((r) => r.id === placed.id), mine.find((r) => r.id !== placed.id));
}

/** A call scored from its two legs' transcripts, printed. */
function scored(variant: string, callId: string, ours: Row | undefined, theirs: Row | undefined): Result {
  printSides([['our caller', ours], ['the agent (answering assistant)', theirs]]);
  const result = { variant, callId, caller: readingsOf(lines(ours), 'caller'), heard: readingsOf(lines(theirs), 'them') };
  report(result);
  return result;
}

/** A call this test placed earlier, read back from staging's D1: its variant is the one its brief's facts were written in. */
async function rescore(callId: string): Promise<Result> {
  const row = await db.prepare('SELECT brief, created_at, ended_at FROM calls WHERE id = ? AND account_id = ?').bind(callId, business.id).first<{ brief: string; created_at: number; ended_at: number | null }>();
  if (!row) throw new Error(`${callId} is not a call placed by the staging business account`);
  const { facts } = JSON.parse(row.brief) as { facts: string };
  const variant = Object.keys(VARIANTS).find((v) => facts.includes(`Reservation ${VARIANTS[v].write(VARIANTS[v].numbers.reservation)}, case ${VARIANTS[v].write(VARIANTS[v].numbers.case)}.`));
  if (!variant) throw new Error(`${callId}'s brief has no variant's numbers: not a call from this test`);
  const { results: legs } = await db
    .prepare(`SELECT id, account_id, direction, status, end_reason, answered_at, ended_at, transcript FROM calls WHERE id = ? OR (account_id = ? AND direction = 'inbound' AND answered_at BETWEEN ? AND ?) ORDER BY created_at`)
    .bind(callId, person.id, row.created_at, row.ended_at ?? row.created_at + 10 * 60_000)
    .all<Row>();
  console.log(`\n${variant}: ${callId}`);
  return scored(variant, callId, legs.find((r) => r.id === callId), legs.find((r) => r.id !== callId));
}

function report(r: Result): void {
  const want = VARIANTS[r.variant].numbers;
  console.log('\nwhat our caller said (its own transcript):');
  for (const x of r.caller) {
    const diff = x.kind === 'other' ? '' : difference(x.digits, want[x.kind]);
    const mark = x.kind === 'other' ? '  ?  ' : !diff ? 'PASS ' : x.cutOff ? 'CUT  ' : 'FAIL ';
    console.log(`  ${mark} ${x.kind.padEnd(11)} ${x.digits.padEnd(9)} "${x.said}"${diff ? `  (${diff})` : ''}${x.cutOff ? '  [the line stops here, mid-sentence]' : ''}`);
  }
  if (!r.caller.length) console.log('  (no numbers)');
  console.log('what the agent heard (its transcription of the line):');
  for (const x of r.heard) console.log(`        ${x.kind.padEnd(11)} ${x.digits.padEnd(9)} "${x.said}"${x.kind !== 'other' && x.digits !== want[x.kind] ? '  (not the number)' : ''}`);
  if (!r.heard.length) console.log('  (no numbers)');
}

/** Places each variant's calls one at a time, with the person number playing the agent for the run. */
async function placeAll(): Promise<void> {
  const profile = await db.prepare('SELECT fields FROM profiles WHERE account_id = ?').bind(person.id).first<{ fields: string }>();
  if (!profile) throw new Error('the staging person account has no profile');
  const fields = JSON.parse(profile.fields) as Record<string, string>;
  const setFields = (json: string) => db.prepare('UPDATE profiles SET fields = ? WHERE account_id = ?').bind(json, person.id).run();
  // A ^C mid-run still gives the person number its own greeting back.
  process.once('SIGINT', () => void setFields(profile.fields).finally(() => process.exit(130)));
  try {
    await setFields(JSON.stringify({ ...fields, assistant_name: 'Dana', answering_instructions: AGENT }));
    for (const variant of variants) {
      const { numbers, write } = VARIANTS[variant];
      console.log(`\n==== ${variant}: the brief says "Reservation ${write(numbers.reservation)}, case ${write(numbers.case)}."`);
      for (let i = 1; i <= callsEach; i++) {
        if (results.length) await sleep(gapS * 1000);
        const r = await run(variant, i, callsEach);
        results.push(r);
        if (r.error) {
          blocked = `${r.callId}: ${r.error}`;
          return;
        }
      }
    }
  } finally {
    await setFields(profile.fields);
  }
}

let blocked: string | null = null;
if (values.score) for (const id of values.score) results.push(await rescore(id));
else await placeAll();

console.log('\n==== summary: every reading of the two numbers, by how the brief wrote them');
const checks: [string, boolean][] = [];
for (const variant of new Set(results.map((r) => r.variant))) {
  const rs = results.filter((r) => r.variant === variant && !r.error);
  if (!rs.length) continue;
  const want = VARIANTS[variant].numbers;
  const scored = rs.flatMap((r) => r.caller.filter((x): x is Reading & { kind: Kind } => x.kind !== 'other'));
  // A reading the line stops in the middle of was talked over, not misread: counted apart.
  const ours = scored.filter((x) => x.digits === want[x.kind] || !x.cutOff);
  const cut = scored.filter((x) => !ours.includes(x));
  const wrong = ours.filter((x) => x.digits !== want[x.kind]);
  const heard = rs.flatMap((r) => r.heard.filter((x): x is Reading & { kind: Kind } => x.kind !== 'other'));
  const heardWrong = heard.filter((x) => x.digits !== want[x.kind]);
  console.log(`\n${variant} (${rs.length} calls): our caller ${ours.length - wrong.length}/${ours.length} finished readings right, ${cut.length} more cut off; the agent heard ${heard.length - heardWrong.length}/${heard.length} right`);
  for (const kind of ['reservation', 'case'] as const) {
    const k = ours.filter((x) => x.kind === kind);
    console.log(`  ${kind} ${want[kind]}: ${k.filter((x) => x.digits === want[kind]).length}/${k.length} right`);
  }
  for (const x of wrong) console.log(`  ${x.kind} said "${x.said}" (${difference(x.digits, want[x.kind])})`);
  for (const x of cut) console.log(`  ${x.kind} cut off at "${x.said}"`);
  // Numbers not taken as either one (a date, the card, or two run together): unscored, so shown.
  for (const x of rs.flatMap((r) => r.caller.filter((y) => y.kind === 'other'))) console.log(`  not scored: "${x.said}"`);
  checks.push([`${variant}: our caller said every digit in every reading (${ours.length - wrong.length}/${ours.length})`, ours.length > 0 && wrong.length === 0]);
}
if (blocked) console.log(`\nSTOPPED  a call never connected, so the run ended early: ${blocked}`);
const ok = verdict(checks);
process.exit(blocked || !checks.length ? 2 : ok ? 0 : 1);
