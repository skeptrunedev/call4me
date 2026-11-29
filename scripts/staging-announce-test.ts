/**
 * announce_ai end to end on staging: the caller opens by saying it's an AI and that the call is
 * recorded, and asks if that's okay, before it gets to the task.
 *
 *   npm run staging:announce-test
 *
 * Staging's business account calls its own number with announce_ai: true; staging's assistant answers
 * as the business. Passes when the caller's first turn to that person says both, and the caller then
 * gets to the task. Hangs up once they've talked and prints both sides.
 */
import { business, call, callsSinceStart, lines, printSides, sleep, untilAnswered, untilTalking, verdict } from './staging-api';

const placed = await call('POST', '/calls', {
  to: business.phone_number,
  business: 'Staging Announce Test',
  goal: 'Ask whether they would be open to a short intro meeting next week about a free small AI project.',
  category: 'general',
  details: { questions: 'Would you be open to a short intro meeting next week?' },
  timezone: 'America/New_York',
  max_minutes: 3,
  announce_ai: true,
});
console.log(`placed ${placed.id}`);
await untilAnswered(placed.id, placed.status);
const talked = await untilTalking(placed.id);
await sleep(10_000);
await call('POST', `/calls/${placed.id}/hang-up`).catch(() => {});

let rows = await callsSinceStart([business.id]);
for (let i = 0; i < 30 && !(rows.length >= 2 && rows.every((r) => r.ended_at)); i++) {
  await sleep(2_000);
  rows = await callsSinceStart([business.id]);
}
const ours = rows.find((r) => r.id === placed.id);
printSides([['caller', ours], ['business', rows.find((r) => r.direction === 'inbound')]]);

// The caller's first turn: what it says before the business next speaks.
const t = lines(ours);
const first = t.findIndex((l) => l.role === 'caller');
const next = t.findIndex((l, i) => i > first && l.role === 'them');
const opener = first < 0 ? '' : t.slice(first, next < 0 ? undefined : next).filter((l) => l.role === 'caller').map((l) => l.text).join(' ');
const later = next < 0 ? '' : t.slice(next).filter((l) => l.role === 'caller').map((l) => l.text).join(' ');
console.log(`\nopener: ${opener}`);

const ok = verdict([
  ['the assistants got talking', talked],
  ["the caller's first turn says it's an AI", /\bAI\b/.test(opener)],
  ['and that the call is recorded', /record/i.test(opener)],
  ['and asks if that is okay', /\?/.test(opener)],
  ['then it gets to the task', /meeting|project/i.test(`${opener} ${later}`)],
]);
process.exitCode = ok ? 0 : 1;
