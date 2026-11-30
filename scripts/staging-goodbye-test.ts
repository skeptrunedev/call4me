/**
 * The caller ends a call on its own, and its goodbye is the last thing it says: no "okay, hanging up".
 *
 *   npm run staging:goodbye-test [-- --calls 3]
 *
 * Staging's business account calls its own number with a one-question task and lets the caller hang
 * up by itself (end_call), never through the API. Passes when every call ended that way and no line
 * from either assistant mentions hanging up. Nov 29, 2026: eleven placed calls in a week ended
 * "Bye. 'Kay, hanging up."
 */
import { business, call, callsSinceStart, lines, printSides, sleep, untilAnswered, verdict, type Row } from './staging-api';

const n = Number(process.argv[process.argv.indexOf('--calls') + 1]) || 3;
const HANGUP_TALK = /\bhang(ing|in'?)\b(?!\s+on)/i;
const results: { ended: boolean; byCaller: boolean; said: string[] }[] = [];

for (let i = 0; i < n; i++) {
  const since = Date.now();
  const placed = await call('POST', '/calls', {
    to: business.phone_number,
    business: 'Staging Goodbye Test',
    goal: 'Ask what hours they are open today, then say thanks and goodbye.',
    category: 'general',
    details: { questions: 'What hours are you open today?' },
    timezone: 'America/Chicago',
    max_minutes: 2,
  });
  console.log(`call ${i + 1}/${n}: placed ${placed.id}`);
  await untilAnswered(placed.id, placed.status);
  // This call's two legs: ours, and the one staging's assistant answered.
  const legs = (rows: Row[]) => rows.filter((r) => r.id === placed.id || (r.direction === 'inbound' && (r.answered_at ?? 0) >= since));
  let mine = legs(await callsSinceStart([business.id]));
  for (let j = 0; j < 60 && !(mine.length >= 2 && mine.every((r) => r.ended_at)); j++) {
    await sleep(2_000);
    mine = legs(await callsSinceStart([business.id]));
  }
  const ours = mine.find((r) => r.id === placed.id);
  const theirs = mine.find((r) => r.id !== placed.id);
  printSides([['caller', ours], ['business', theirs]]);
  const said = [...lines(ours), ...lines(theirs)].filter((l) => l.role === 'caller' && HANGUP_TALK.test(l.text)).map((l) => l.text);
  // Either assistant may say bye and hang up first; both are the call ending on its own.
  results.push({ ended: Boolean(ours?.ended_at), byCaller: [ours, theirs].some((r) => /end_call/.test(r?.end_reason ?? '')), said });
  if (!ours?.ended_at) await call('POST', `/calls/${placed.id}/hang-up`).catch(() => {});
}

for (const r of results) for (const s of r.said) console.log(`said: ${s}`);
process.exitCode = verdict([
  [`all ${n} calls ended`, results.every((r) => r.ended)],
  ['each call was hung up by one of the assistants (end_call), not the API', results.every((r) => r.byCaller)],
  ['neither assistant ever said it was hanging up', results.every((r) => r.said.length === 0)],
]) ? 0 : 1;
