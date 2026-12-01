/**
 * A phone menu that loops without ever pausing, on staging: does our caller press its key?
 *
 *   npm run staging:looping-menu-test
 *
 * On Nov 28 a customer called four Quebec Costcos in French with a 2-minute limit. Three heard the
 * bilingual greeting ("pour poursuivre en français, appuyez sur le 1. For English message, press
 * two") loop for the whole call and never pressed a key (call_fmu3tfyie2qr0w8g,
 * call_gkpz1afx5sgoxyyu, call_8w68c2udq8zpr6kj). The ivr probe's `costco` scenario
 * (routes/ivr-probe.ts) replays that greeting on the probe's test number; this points the probe at
 * staging's copy and places the same call from staging's business account.
 *
 * Passes when the key went in before the call's wrap-up point (75s in: session.ts puts it at
 * max(30, max_minutes * 60 - 45)s), timed by the voice Worker's press_digits log, and our caller got
 * the PlayStation answer. The log is read after the call with the team's cflogs CLI (Workers
 * Observability), which keeps each line's own time; wrangler tail delivers the voice session's lines
 * late or not at all. The transcript can't time the key: the greeting's line runs on into the
 * employee's. It also says whether the voice model pressed the key itself or the missed-menu check
 * started the back office ("no hand-off after a phone menu"), which is what a looping greeting needs.
 */
import { execFileSync } from 'node:child_process';
import { at, call, db, lines, printSides, sleep, untilAnswered, verdict, type Row } from './staging-api';
import { pointProbe } from './staging-probe';

const MAX_MINUTES = 2;
const WRAP_AFTER_S = 75;

/** The voice Worker's lines about `callId` between `from` and `to`, oldest first, with their own times. */
function voiceLog(callId: string, from: number, to: number): { at: number; text: string }[] {
  const out = execFileSync('cflogs', ['query', '-w', 'call4me-voice-staging', '--from', String(from), '--to', String(to), '-q', callId, '-n', '500', '--json'], { encoding: 'utf8' });
  return out
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l))
    .map((e) => ({ at: Number(e.timestamp), text: String(e.source?.message ?? '') }));
}

let probe: Awaited<ReturnType<typeof pointProbe>> | null = null;
let row: Row | null = null;
let callId = '';
let answeredAt = 0;
try {
  probe = await pointProbe('/probe/ivr/costco');
  const placed = await call('POST', '/calls', {
    to: probe.number,
    business: 'Costco Terrebonne',
    goal: 'Ask in French: Is any PlayStation 5 console or bundle physically in stock today? Please check inventory, quantity, edition and price. No reservation or purchase.',
    category: 'general',
    details: { questions: 'Is any PlayStation 5 in stock today, how many, which edition and at what price?' },
    timezone: 'America/Toronto',
    max_minutes: MAX_MINUTES,
  });
  callId = placed.id;
  console.log(`placed ${callId}: ${MAX_MINUTES}-minute limit`);
  await untilAnswered(callId, placed.status);
  answeredAt = Date.now();
  console.log(`answered at ${at(answeredAt)}`);
  let status = 'in_progress';
  for (let i = 0; i < 150 && status === 'in_progress'; i++) {
    await sleep(2_000);
    status = (await call('GET', `/calls/${callId}`)).status;
  }
  if (status === 'in_progress') {
    await call('POST', `/calls/${callId}/hang-up`).catch(() => {});
    console.log('the call was still going 5 minutes in; hung it up');
  }
  console.log(`ended at ${at(Date.now())} (${status})`);
  await sleep(5_000);
  row = await db.prepare('SELECT id, account_id, direction, status, end_reason, answered_at, ended_at, transcript FROM calls WHERE id = ?').bind(callId).first<Row>();
} finally {
  await probe?.restore();
}

printSides([['our caller', row ?? undefined]]);
const pickup = row?.answered_at ?? answeredAt;
// Observability takes a little while to have the call's lines.
let log: { at: number; text: string }[] = [];
for (let i = 0; i < 12 && !log.some((l) => l.text.includes('press_digits')); i++) {
  if (i) await sleep(5_000);
  log = voiceLog(callId, pickup - 60_000, (row?.ended_at ?? Date.now()) + 60_000);
}
const since = (ms: number) => `${((ms - pickup) / 1000).toFixed(1)}s`;
const keys = log.filter((l) => l.text.includes('press_digits'));
const missed = log.filter((l) => l.text.includes('no hand-off after a phone menu'));
console.log(`\nkeys pressed (voice Worker log):\n${keys.map((k) => `  ${since(k.at)} after pickup: ${k.text.replace(/^.*press_digits /, '')}`).join('\n') || '  none'}`);
console.log(`missed-menu check started the back office: ${missed.map((m) => since(m.at)).join(', ') || 'never (the voice model handled the menu itself)'}`);
const firstKey = keys[0] ? (keys[0].at - pickup) / 1000 : Infinity;
const answered = lines(row ?? undefined).some((l) => l.role === 'them' && /cinq cents?|five hundred|549/i.test(l.text));
const passed = verdict([
  [`a key went in before the wrap-up point at ${WRAP_AFTER_S}s (${Number.isFinite(firstKey) ? `${firstKey.toFixed(0)}s` : 'never'})`, firstKey < WRAP_AFTER_S],
  ['our caller got the PlayStation answer', answered],
]);
process.exit(passed ? 0 : 1);
