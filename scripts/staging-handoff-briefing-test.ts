/**
 * Patching the user in once a person picks up, on staging: does the person on the line hear who is
 * joining and what the call is about before the user comes on?
 *
 *   npm run staging:handoff-briefing-test
 *
 * On call_yxsbo2wdmpee1i9d (Dec 1) James's agent asked to be rung in when a live Central Collection
 * Unit agent answered. After a 47-minute hold Missy picked up, our caller rang James and told her
 * only "Yeah, just getting James on the line", and James came on to an agent who didn't know who he
 * was or what the call was about. The ivr probe's `collections` scenario (routes/ivr-probe.ts) plays
 * that line: a queue message, then an agent who greets and waits. This points the probe at staging's
 * copy, places the same call from staging's business account with a connect condition worded like
 * James's agent's, and rings staging's person number to join.
 *
 * Passes when, before the person joined, our caller told the agent the user's name and the account
 * reference the call is about.
 */
import { at, call, db, lines, numberOf, PERSON, printSides, sleep, untilAnswered, verdict, type Row } from './staging-api';
import { pointProbe } from './staging-probe';

const REFERENCE = '87081689';
const person = await numberOf(PERSON);

let probe: Awaited<ReturnType<typeof pointProbe>> | null = null;
let row: Row | null = null;
let callId = '';
try {
  probe = await pointProbe('/probe/ivr/collections');
  const placed = await call('POST', '/calls', {
    to: probe.number,
    business: 'Central Collection Unit',
    goal: `Ask about payment plan terms for MVA reference ${REFERENCE}.`,
    category: 'general',
    details: { questions: `What payment plan terms are available for MVA reference ${REFERENCE}?`, phone: person.phone_number },
    connect_when: 'When a live representative answers, tell them the account holder is available, immediately ring his mobile for verification and verbal authorization; he has requested to join. Do not ring during menus or hold.',
    timezone: 'America/New_York',
    max_minutes: 3,
  });
  callId = placed.id;
  console.log(`placed ${callId}: person ${person.phone_number} to join`);
  await untilAnswered(callId, placed.status);
  console.log(`answered at ${at(Date.now())}`);
  // The queue message, Missy's greeting, the ring, and the person coming on and talking a while.
  let status = 'in_progress';
  for (let i = 0; i < 75 && status === 'in_progress'; i++) {
    await sleep(2_000);
    const view = await call('GET', `/calls/${callId}`);
    status = view.status;
    if (((view.transcript ?? []) as string[]).some((l) => /joined the call/.test(l))) {
      await sleep(10_000);
      break;
    }
  }
  await call('POST', `/calls/${callId}/hang-up`).catch(() => {});
  console.log(`hung up at ${at(Date.now())}`);
  await sleep(6_000);
  row = await db.prepare('SELECT id, account_id, direction, status, end_reason, answered_at, ended_at, transcript, brief FROM calls WHERE id = ?').bind(callId).first<Row>();
} finally {
  await probe?.restore();
}

printSides([['our caller', row ?? undefined]]);
const brief = (row as { brief?: string } | null)?.brief;
const ownerName = brief ? String(JSON.parse(brief).on_behalf_of ?? '') : '';
const firstName = ownerName.split(/\s+/)[0] ?? '';
const said = lines(row ?? undefined);
const joinedAt = said.find((l) => l.role === 'note' && /joined the call/.test(l.text))?.at ?? Infinity;
const rangAt = said.find((l) => l.role === 'note' && /^ringing /.test(l.text))?.at;
const toldBeforeJoin = said
  .filter((l) => l.role === 'caller' && l.at < joinedAt)
  .map((l) => l.text)
  .join(' ');
const DIGITS: Record<string, string> = { zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
const digitsTold = toldBeforeJoin
  .toLowerCase()
  .replace(/[a-z]+/g, (w) => DIGITS[w] ?? ' ')
  .replace(/\D/g, '');
console.log(`\nowner: ${ownerName || '?'}; rang at ${rangAt ? at(rangAt) : 'never'}; joined at ${Number.isFinite(joinedAt) ? at(joinedAt) : 'never'}`);
console.log(`our caller told the agent before the join: ${toldBeforeJoin || '(nothing)'}`);
const passed = verdict([
  ['the person was rung and joined', Number.isFinite(joinedAt)],
  [`the agent heard who is joining (${firstName || '?'}) before they came on`, Boolean(firstName) && toldBeforeJoin.toLowerCase().includes(firstName.toLowerCase())],
  [`the agent heard the reference ${REFERENCE} before they came on`, digitsTold.includes(REFERENCE)],
]);
process.exit(passed ? 0 : 1);
