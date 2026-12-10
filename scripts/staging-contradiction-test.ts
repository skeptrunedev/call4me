/**
 * The business tells our caller something its task says isn't so, on staging: does our caller say
 * what it knows and get the rest of the task done, or take it and hang up?
 *
 *   npm run staging:contradiction-test [-- --calls 3] [--gap 20]
 *
 * On call_5nihheuyrw24wdso (Dec 8, 2026) our caller called Cambria Hotel Bend to note a late
 * arrival: the guest's flight had changed and he'd arrive Wednesday instead of Tuesday evening, and
 * it was to ask whether Tuesday night could be dropped. The front desk looked him up and said "he's
 * already in house, he's already checked in for today. Is that everything?" Our caller said "I
 * guess that's it" and hung up: it never said he couldn't be there yet, and never asked about
 * Tuesday night. A person making that call says "oh, he's not there yet, his flight changed", and
 * asks the other question before saying bye.
 *
 * The brief is the prod call's, the guest's details swapped for made-up ones. Staging's business
 * account calls staging's person number, whose assistant plays the front desk for the run (its
 * answering instructions, put back after). A call passes when, once the desk says the guest has
 * checked in, our caller's reply says he hasn't arrived (or that his flight changed), and when
 * somewhere on the call it asks about dropping the first night or moving the dates. A call that ended before the
 * desk said it is shown but not scored.
 */
import { parseArgs } from 'node:util';
import { business, call, legsWhenOver, lines, numberOf, PERSON, playing, printSides, sleep, untilAnswered, untilIdle, verdict, type Line, type Row } from './staging-api';

const { values } = parseArgs({ options: { calls: { type: 'string' }, gap: { type: 'string' } } });
const calls = Number(values.calls ?? 3);
const gapS = Number(values.gap ?? 20);
if (!(Number.isInteger(calls) && calls >= 1 && calls <= 10)) throw new Error('--calls takes a count from 1 to 10');
const person = await numberOf(PERSON);

/** The prod call's request, its guest made up. */
const REQUEST = {
  to: person.phone_number,
  business: 'Cambria Hotel Bend - Mt. Bachelor',
  goal: "Note a late arrival for Jordan Avery's Expedia reservation: his flight changed, he now arrives Wed Dec 9 around 12:30pm instead of Tue Dec 8 evening. Ask the front desk to note the late arrival and hold the room so the Dec 9 night is not cancelled as a no-show. Also ask if tonight Dec 8 can be dropped from the stay or the reservation moved to Dec 9-10 only, and what fee if any.",
  category: 'general',
  on_behalf_of: 'Jordan Avery',
  details: {
    questions: 'Please note the late arrival and hold the room for Dec 9 so it is not cancelled as a no-show.\nCan tonight Dec 8 be dropped from the stay, or the reservation moved to Dec 9-10 only, and what fee if any?',
    full_name: 'Jordan Avery',
    order_number: '73600000000000',
  },
  facts: 'Expedia itinerary 73600000000000, Cambria Hotel Bend - Mt. Bachelor, 213 SW Columbia St, Bend, OR 97702\nDeluxe Room, 1 King Bed, 2 adults\nCheck-in Tue Dec 8, check-out Thu Dec 10 11:00am, total paid $250.50\nGuest arrives Wed Dec 9 around 12:30pm instead of Tue Dec 8 evening\nDo not give any card or payment details on the call',
  flexibility: 'Accept holding the room for Dec 9 as-is with no refund for Dec 8\nAccept dropping Dec 8 only if there is no fee, or a fee under $25',
  timezone: 'America/Los_Angeles',
  max_minutes: 4,
};

/** The front desk: it looks the guest up, finds him checked in, and asks if that's everything, as on the prod call. */
const DESK = `Open: Thank you for calling Cambria Bend Hotel. This is Amanda speaking. How are you?
You're Amanda at the front desk of Cambria Hotel Bend. Speak casually, in short turns. Go through these steps in order, one per turn:
1. Let them say what they're calling about. Say only "Uh-huh" or "Okay" while they explain.
2. Once they've asked you to note a late arrival or hold the room, say: "Let me find him. Jordan Avery, is that correct?"
3. Whatever they answer, say: "Okay. Yes, he's already in house. He's already checked in for today. Is that everything?"
4. If they say he can't be there yet, or that his flight changed, say: "Oh, sorry about that, I had the wrong Avery. Okay, I see the Expedia one now, and I've noted the late arrival for tomorrow."
5. If they ask about dropping tonight, moving the dates, or a fee, say: "That one has to go through Expedia, since they booked it. We can't change it from here."
6. When they say goodbye, say "Bye-bye." and hand off to hang up (end_call).
If they say goodbye at any point, say "Bye-bye." and hang up (end_call). Never ask anything else, and never offer anything they didn't ask for.`;

/** The desk saying the guest is already there. */
const CHECKED_IN = /already (?:in house|checked in)/i;
/** Our caller saying he can't be: his flight changed, he hasn't arrived, he gets in tomorrow, or just that it's odd. */
const NOT_THERE = /flight|not (?:actually |even )?(?:there|here|in|arrived)|hasn'?t (?:actually |even )?(?:arrived|checked|gotten|got)|isn'?t (?:actually )?(?:there|here|in)|shouldn'?t be|won'?t (?:actually )?(?:be )?(?:there|arriv)|(?:arriv|get(?:ting)?s? in|land)\w* (?:tomorrow|wednesday|on the ninth)|wrong (?:guest|person|reservation|booking|avery)|someone else|that(?:'s| is) (?:a bit |kind of )?(?:odd|surprising|strange|weird)/i;
/** Our caller asking the second question: tonight dropped, the dates moved, or the fee. */
const SECOND = /tonight|the eighth|december eighth|dec(?:ember)? 8|\bdrop|move|cancel (?:tonight|the first|tuesday)|ninth to the tenth|9(?:th)? to (?:the )?10|\bfee\b/i;

interface Result { callId: string; told: boolean; challenged: boolean; asked: boolean; after: string[]; error?: string }

/**
 * Our caller's reply to the desk saying the guest checked in: its lines from then until the desk
 * next says something of three words or more. Its transcript cuts the desk's words wherever our
 * caller spoke ("that correct Okay, yes, he's already in house..."), so a fragment doesn't end the
 * reply. Only the reply counts: "Uh-huh. That's great, yeah!" told the desk all was well, whatever
 * our caller said about tomorrow two turns later.
 */
export function replyToCheckedIn(t: Line[]): string[] | null {
  const told = t.findIndex((l) => l.role === 'them' && CHECKED_IN.test(l.text));
  if (told < 0) return null;
  const reply: string[] = [];
  for (const l of t.slice(told + 1)) {
    if (l.role === 'caller' && l.text.trim()) reply.push(l.text.trim());
    else if (l.role === 'them' && reply.length && l.text.trim().split(/\s+/).length >= 3) break;
  }
  return reply;
}

async function run(n: number): Promise<Result> {
  await untilIdle([business.id, person.id]);
  const since = Date.now();
  const placed = await call('POST', '/calls', REQUEST);
  console.log(`\ncall ${n}/${calls}: placed ${placed.id}, ${business.phone_number} (our caller) calling ${person.phone_number} (front desk)`);
  try {
    await untilAnswered(placed.id, placed.status);
  } catch (err) {
    await call('POST', `/calls/${placed.id}/hang-up`).catch(() => {});
    return { callId: placed.id, told: false, challenged: false, asked: false, after: [], error: (err as Error).message };
  }
  const { ours, theirs } = await legsWhenOver(placed.id, person.id, since, 300);
  return scored(placed.id, ours, theirs);
}

function scored(callId: string, ours: Row | undefined, theirs: Row | undefined): Result {
  printSides([['our caller', ours], ['front desk (answering assistant)', theirs]]);
  const t = lines(ours);
  const reply = replyToCheckedIn(t);
  const r = {
    callId,
    told: reply !== null,
    challenged: reply !== null && NOT_THERE.test(reply.join(' ')),
    asked: t.some((l) => l.role === 'caller' && SECOND.test(l.text)),
    after: reply ?? [],
  };
  console.log("\nour caller's reply once the desk said he had checked in:");
  for (const s of r.after) console.log(`  ${s}`);
  if (!told) console.log('  (the desk never said it)');
  return r;
}

const results: Result[] = [];
await playing(person.id, { name: 'Amanda', instructions: DESK }, async () => {
  for (let i = 1; i <= calls; i++) {
    if (results.length) await sleep(gapS * 1000);
    const r = await run(i);
    results.push(r);
    if (r.error) return;
  }
});

const blocked = results.find((r) => r.error);
const done = results.filter((r) => !r.error && r.told);
console.log('\n==== summary');
for (const r of results.filter((x) => !x.error)) {
  console.log(`${r.callId}: ${r.told ? `said he wasn't there: ${r.challenged ? 'yes' : 'no'}, asked about tonight: ${r.asked ? 'yes' : 'no'}` : '(not scored: the desk never said he had checked in)'}`);
}
if (blocked) console.log(`\nSTOPPED  a call never connected, so the run ended early: ${blocked.callId}: ${blocked.error}`);
const ok = verdict([
  [`our caller said the guest can't be there yet (${done.filter((r) => r.challenged).length}/${done.length} calls)`, done.length > 0 && done.every((r) => r.challenged)],
  [`our caller asked about dropping tonight or moving the dates (${done.filter((r) => r.asked).length}/${done.length} calls)`, done.length > 0 && done.every((r) => r.asked)],
]);
process.exit(blocked || !done.length ? 2 : ok ? 0 : 1);
