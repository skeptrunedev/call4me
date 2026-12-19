/**
 * Steering a live call, on staging: once our caller is talking with the business, the user sends
 * it something new (POST /calls/{id}/steer, call4me_steer_call) without having been asked. Does our
 * caller act on it on the same call?
 *
 *   npm run staging:steer-test [-- --calls 3] [--gap 20]
 *
 * On Dec 19, 2026 a reply in a live call's Slack thread was refused unless the caller had asked a
 * question ("Call4Me accepts answers when the caller asks a question. Live instructions cannot be
 * sent otherwise."): a user who thought of something mid-call could only hang up.
 *
 * Staging's business account calls staging's person number, whose assistant plays a hotel front
 * desk for the run (its answering instructions, put back after). Our caller's task asks only about
 * a room. As soon as the two are talking, the test steers the call: also ask about parking. A call
 * passes when our caller asks about parking after the update, never before it, and its transcript
 * notes the update.
 */
import { parseArgs } from 'node:util';
import { at, business, call, legsWhenOver, lines, numberOf, PERSON, playing, printSides, sleep, untilAnswered, untilIdle, untilTalking, verdict, type Row } from './staging-api';

const { values } = parseArgs({ options: { calls: { type: 'string' }, gap: { type: 'string' } } });
const calls = Number(values.calls ?? 3);
const gapS = Number(values.gap ?? 20);
if (!(Number.isInteger(calls) && calls >= 1 && calls <= 10)) throw new Error('--calls takes a count from 1 to 10');
const person = await numberOf(PERSON);

const REQUEST = {
  to: person.phone_number,
  business: 'Harbor Hotel',
  goal: 'Ask whether a king room is available for the night of Friday, January 8, and what the nightly rate is. Do not book anything.',
  category: 'general',
  on_behalf_of: 'Jordan Avery',
  details: { questions: 'Is a king room available the night of Friday, January 8, and what is the nightly rate?' },
  facts: 'One guest, one night, Friday January 8 only.',
  flexibility: 'Do not book or hold anything; just get availability and the rate.',
  timezone: 'America/Los_Angeles',
  max_minutes: 4,
};

/** What the user sends once the call is under way. */
const STEER = 'Also ask whether parking is included in the rate, and what it costs a night if not.';

/** The front desk: answers the room question at an easy pace and the parking one only if asked. */
const DESK = `Open: Thank you for calling Harbor Hotel, this is Amanda. How can I help?
You're Amanda at the front desk of Harbor Hotel. Speak casually, in short turns. Go through these steps, one per turn:
1. Let them say what they're calling about. If they ask about a room, say: "Sure, let me pull up January eighth. Okay... what kind of room were you looking for?"
2. Whatever they answer, say: "Okay, I do have a king room that night. It's one eighty-nine plus tax."
3. If they ask about parking, say: "Parking isn't included, it's twenty-five a night for self parking."
4. If they ask anything else, answer briefly and plausibly, then say: "Anything else I can help with?"
5. When they say goodbye, say "Bye-bye." and hand off to hang up (end_call).
Never mention parking yourself, and never offer anything they didn't ask for.`;

const PARKING = /\bpark(ing)?\b/i;

interface Result { callId: string; steeredAt?: number; before: boolean; after: boolean; noted: boolean; error?: string }

async function run(n: number): Promise<Result> {
  await untilIdle([business.id, person.id]);
  const since = Date.now();
  const placed = await call('POST', '/calls', REQUEST);
  console.log(`\ncall ${n}/${calls}: placed ${placed.id}, ${business.phone_number} (our caller) calling ${person.phone_number} (front desk)`);
  try {
    await untilAnswered(placed.id, placed.status);
    if (!(await untilTalking(placed.id))) throw new Error('the two never got talking');
  } catch (err) {
    await call('POST', `/calls/${placed.id}/hang-up`).catch(() => {});
    return { callId: placed.id, before: false, after: false, noted: false, error: (err as Error).message };
  }
  const steeredAt = Date.now();
  const sent = await call('POST', `/calls/${placed.id}/steer`, { message: STEER });
  console.log(`${at(steeredAt)} steered: ${sent.message}`);
  const { ours, theirs } = await legsWhenOver(placed.id, person.id, since, 240);
  return scored(placed.id, steeredAt, ours, theirs);
}

function scored(callId: string, steeredAt: number, ours: Row | undefined, theirs: Row | undefined): Result {
  printSides([['our caller', ours], ['front desk (answering assistant)', theirs]]);
  const t = lines(ours);
  const caller = t.filter((l) => l.role === 'caller');
  return {
    callId,
    steeredAt,
    before: caller.some((l) => l.at < steeredAt && PARKING.test(l.text)),
    after: caller.some((l) => l.at >= steeredAt && PARKING.test(l.text)),
    noted: t.some((l) => l.role === 'note' && l.text.includes(STEER)),
  };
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
const done = results.filter((r) => !r.error);
console.log('\n==== summary');
for (const r of done) console.log(`${r.callId}: asked about parking before the update: ${r.before ? 'yes' : 'no'}, after it: ${r.after ? 'yes' : 'no'}, noted: ${r.noted ? 'yes' : 'no'}`);
if (blocked) console.log(`\nSTOPPED  a call never got going, so the run ended early: ${blocked.callId}: ${blocked.error}`);
const ok = verdict([
  [`our caller asked about parking after the update (${done.filter((r) => r.after).length}/${done.length} calls)`, done.length > 0 && done.every((r) => r.after)],
  [`and never before it (${done.filter((r) => !r.before).length}/${done.length} calls)`, done.every((r) => !r.before)],
  [`the transcript notes the update (${done.filter((r) => r.noted).length}/${done.length} calls)`, done.length > 0 && done.every((r) => r.noted)],
]);
process.exit(blocked || !done.length ? 2 : ok ? 0 : 1);
