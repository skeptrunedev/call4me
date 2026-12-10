/**
 * The user tells our caller something new mid-call (call4me_tell_caller, POST /api/calls/{id}/tell),
 * on staging: does the caller act on it?
 *
 *   npm run staging:tell-caller-test
 *
 * Staging's business account calls staging's person number, whose assistant plays a bakery for the
 * run (its answering instructions, put back after). The call's task asks only about sourdough. Two
 * calls: one gets "also ask what time they open on Sunday" once the two are talking, the other gets
 * it while the phone still rings, before any voice session could hear it. A call passes when our
 * caller asks about Sunday after the instruction went in, in its own words rather than reading the
 * instruction out, and the transcript notes the instruction.
 */
import { business, call, legsWhenOver, lines, numberOf, PERSON, playing, printSides, untilAnswered, untilIdle, untilTalking, verdict, type Row } from './staging-api';

const person = await numberOf(PERSON);
const INSTRUCTION = 'Also ask what time they open on Sunday.';

const REQUEST = {
  to: person.phone_number,
  business: 'Rise Bakery',
  goal: 'Ask whether they have sourdough loaves left today.',
  category: 'general',
  on_behalf_of: 'Jordan Avery',
  details: { questions: 'Do you have sourdough loaves left today?' },
  timezone: 'America/Los_Angeles',
  max_minutes: 4,
};

/** The bakery: it takes a moment to check, so the call is still going when the instruction lands, and gives Sunday's hours only when asked. */
const BAKERY = `Open: Rise Bakery, this is Sam.
You're Sam at Rise Bakery. Speak casually, in short turns. Go through these steps in order, one per turn:
1. Let them say what they're calling about.
2. Once they've asked about sourdough, say: "Hmm, let me go check the back. One sec."
3. Whatever they say next, say: "Okay, I'm back. Yes, we've got three sourdough loaves left. Anything else?"
4. If they ask about Sunday or your hours, say: "On Sunday we open at eight."
5. When they say goodbye, say "Bye now." and hand off to hang up (end_call).
If they say goodbye at any point, say "Bye now." and hang up (end_call). Never mention Sunday or your hours unless they ask.`;

const SUNDAY = /sunday/i;
/** Our caller reading the instruction itself to the bakery ("and also go ahead and ask what time they open on Sunday", call_kr0l68ajyrgjnpfz) instead of asking "what time do you open". */
const PARROTED = /\bthey open\b|go ahead and ask|\bask them\b/i;

interface Result { callId: string; when: 'talking' | 'ringing'; toldAt: number; message: string; asked: boolean; parroted: boolean; noted: boolean; error?: string }

async function run(when: Result['when']): Promise<Result> {
  await untilIdle([business.id, person.id]);
  const since = Date.now();
  const placed = await call('POST', '/calls', REQUEST);
  console.log(`\n${when}: placed ${placed.id}, ${business.phone_number} (our caller) calling ${person.phone_number} (the bakery)`);
  let toldAt = 0;
  let message = '';
  const tell = async () => {
    toldAt = Date.now();
    message = (await call('POST', `/calls/${placed.id}/tell`, { instruction: INSTRUCTION })).message;
    console.log(`told the caller "${INSTRUCTION}": ${message}`);
  };
  try {
    if (when === 'ringing') await tell();
    await untilAnswered(placed.id, placed.status);
    if (when === 'talking') {
      if (!(await untilTalking(placed.id))) throw new Error('the two never got talking');
      await tell();
    }
  } catch (err) {
    await call('POST', `/calls/${placed.id}/hang-up`).catch(() => {});
    return { callId: placed.id, when, toldAt, message, asked: false, parroted: false, noted: false, error: (err as Error).message };
  }
  const { ours, theirs } = await legsWhenOver(placed.id, person.id, since, 240);
  return scored(placed.id, when, toldAt, message, ours, theirs);
}

function scored(callId: string, when: Result['when'], toldAt: number, message: string, ours: Row | undefined, theirs: Row | undefined): Result {
  printSides([['our caller', ours], ['the bakery (answering assistant)', theirs]]);
  const t = lines(ours);
  const after = t.filter((l) => l.role === 'caller' && l.at >= toldAt);
  return {
    callId,
    when,
    toldAt,
    message,
    asked: after.some((l) => SUNDAY.test(l.text)),
    parroted: after.some((l) => PARROTED.test(l.text)),
    noted: t.some((l) => l.role === 'note' && l.text.endsWith(`told the caller: ${INSTRUCTION}`)),
  };
}

const results = await playing(person.id, { name: 'Sam', instructions: BAKERY }, async () => [await run('talking'), await run('ringing')]);

console.log('\n==== summary');
for (const r of results) console.log(`${r.callId} (told while ${r.when}): ${r.error ? `STOPPED: ${r.error}` : `asked about Sunday after: ${r.asked ? 'yes' : 'no'}, read the instruction out: ${r.parroted ? 'yes' : 'no'}, noted on the transcript: ${r.noted ? 'yes' : 'no'}`}`);
const blocked = results.some((r) => r.error);
const ok = verdict(
  results.flatMap((r) => [
    [`told while ${r.when}: our caller asked about Sunday after the instruction (${r.callId})`, !r.error && r.asked],
    [`told while ${r.when}: our caller asked in its own words, never reading the instruction out (${r.callId})`, !r.error && !r.parroted],
    [`told while ${r.when}: the transcript notes the instruction (${r.callId})`, !r.error && r.noted],
  ] as const),
);
process.exit(blocked ? 2 : ok ? 0 : 1);
