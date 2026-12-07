/**
 * Replays the hold meter (src/server/voice/hold.ts) over finished calls' transcripts and compares
 * the hold it finds with the hold each call was billed for. A call the meter now finds more hold on
 * was overcharged by a detection gap fixed since: the difference is what it owes back. Long quiet
 * stretches the meter still doesn't count are listed too, as leads for gaps not fixed yet.
 *
 *   npx tsx scripts/replay-hold.ts [--since 2026-10-14] [--call call_abc] [--json] [--spans]
 *
 * --spans prints each hold the meter finds: when it ran, and the words that started and ended it.
 *
 * Calls of a minute or more: a shorter one has no hold minute to bill at half price.
 *
 * A transcript has words only: the line's sound is not in it, so a hold that started on music with
 * nothing said (afterKey, afterPickup) can't be replayed and shows up as a quiet stretch instead.
 * Reads production's D1, never zero data retention calls. What it prints is call content and account
 * emails: read it in the terminal, don't paste it anywhere.
 */
import { parseArgs } from 'node:util';
import { HoldMeter, type HoldChange } from '../src/server/voice/hold';
import { billedCents } from '../src/server/services/call-store';
import { cliD1 } from './d1-cli';

const { values } = parseArgs({ options: { since: { type: 'string', default: '2026-10-14' }, call: { type: 'string' }, json: { type: 'boolean', default: false }, spans: { type: 'boolean', default: false } } });
const since = Date.parse(`${values.since}T00:00:00Z`);
if (Number.isNaN(since)) throw new Error('--since takes a date like 2026-10-14');
const db = cliD1();
const PAGE = 50;
/** Silence this long with nobody saying a word, outside any hold the meter finds, is worth a look. */
const QUIET_MS = 60_000;

type Line = { role: 'caller' | 'them' | 'note'; text: string; at: number };
type Row = {
  id: string;
  email: string;
  answered_at: number;
  ended_at: number;
  billed_seconds: number;
  hold_seconds: number;
  cost_cents: number;
  hold_cents: number | null;
  end_reason: string | null;
  transcript: string;
};

/**
 * The price per minute a call was billed at: the one its bill comes out to exactly. A bill capped at
 * the credits held for it matches none, and takes the lowest price that would have reached the cap.
 */
function priceOf(row: Row): number | null {
  for (let cents = 1; cents <= 200; cents++) if (billedCents(row.billed_seconds, cents, row.hold_seconds) === row.cost_cents) return cents;
  if (row.hold_cents && row.cost_cents === row.hold_cents)
    for (let cents = 1; cents <= 200; cents++) if (row.hold_cents % cents === 0 && billedCents(row.billed_seconds, cents, row.hold_seconds) >= row.cost_cents) return cents;
  return null;
}

type Span = { from: number; to: number; started: string; ended: string };

/** The meter run over the call's words in order: its hold seconds and holds, and the quiet stretches outside any hold. */
function replay(row: Row): { holdSeconds: number; spans: Span[]; quiet: { from: number; seconds: number }[] } {
  const lines = (JSON.parse(row.transcript) as Line[]).filter((l) => typeof l.at === 'number').sort((a, b) => a.at - b.at);
  const meter = new HoldMeter();
  let holdMs = 0;
  let holdFrom: number | null = null;
  const spans: Span[] = [];
  const offset = (at: number) => Math.round((at - row.answered_at) / 1000);
  const track = (change: HoldChange | null, words: string) => {
    if (change?.type === 'start') {
      holdFrom = change.at;
      spans.push({ from: offset(change.at), to: offset(row.ended_at), started: words, ended: '(the call ended)' });
    }
    if (change?.type === 'end' && holdFrom !== null) {
      holdMs += Math.max(0, change.at - holdFrom);
      holdFrom = null;
      Object.assign(spans.at(-1)!, { to: offset(change.at), ended: words });
    }
  };
  const quiet: { from: number; seconds: number }[] = [];
  let lastWord = row.answered_at;
  const gap = (until: number) => {
    if (holdFrom === null && until - lastWord >= QUIET_MS) quiet.push({ from: Math.round((lastWord - row.answered_at) / 1000), seconds: Math.round((until - lastWord) / 1000) });
  };
  // Time the user spends on the call themselves is billed like the rest, hold or not, and our caller
  // is quiet then, so nothing it says would end a hold the business's words started.
  let personOn = false;
  for (const line of lines) {
    if (line.at < row.answered_at) continue;
    if (line.role === 'note') {
      if (/ joined the call$/.test(line.text)) {
        personOn = true;
        track(meter.stop(line.at), line.text);
      } else if (/ left the call$/.test(line.text)) personOn = false;
      continue;
    }
    if (personOn) {
      lastWord = line.at;
      continue;
    }
    gap(line.at);
    lastWord = line.at;
    track(line.role === 'them' ? meter.them(line.text, line.at) : meter.caller(line.text), `${line.role}: ${line.text}`);
  }
  gap(row.ended_at);
  if (holdFrom !== null) holdMs += Math.max(0, row.ended_at - holdFrom);
  return { holdSeconds: Math.min(Math.round(holdMs / 1000), row.billed_seconds), spans, quiet };
}

let calls = 0;
let owed = 0;
let owedCents = 0;
for (let after = ''; ; ) {
  const { results } = values.call
    ? await db
        .prepare(
          `SELECT c.id, a.email, c.answered_at, c.ended_at, c.billed_seconds, c.hold_seconds, c.cost_cents, c.hold_cents, c.end_reason, c.transcript
           FROM calls c JOIN accounts a ON a.id = c.account_id WHERE c.id = ? AND c.zdr = 0`,
        )
        .bind(values.call)
        .all<Row>()
    : await db
        .prepare(
          `SELECT c.id, a.email, c.answered_at, c.ended_at, c.billed_seconds, c.hold_seconds, c.cost_cents, c.hold_cents, c.end_reason, c.transcript
           FROM calls c JOIN accounts a ON a.id = c.account_id
           WHERE c.zdr = 0 AND c.status = 'completed' AND c.answered_at IS NOT NULL AND c.transcript IS NOT NULL AND c.cost_cents > 0
             AND c.billed_seconds >= 60 AND c.created_at > ? AND c.id > ? ORDER BY c.id LIMIT ${PAGE}`,
        )
        .bind(since, after)
        .all<Row>();
  for (const row of results) {
    if (!row.answered_at || !row.ended_at || !row.transcript) continue;
    calls++;
    const price = priceOf(row);
    const { holdSeconds, spans, quiet } = replay(row);
    const fair = price === null ? null : Math.min(billedCents(row.billed_seconds, price, holdSeconds), row.hold_cents ?? Infinity);
    const over = fair === null ? 0 : Math.max(0, row.cost_cents - fair);
    if (!over && !quiet.length && !values.call) continue;
    if (over) {
      owed++;
      owedCents += over;
    }
    const found = { id: row.id, email: row.email, minutes: Math.ceil(row.billed_seconds / 60), billedHold: row.hold_seconds, replayHold: holdSeconds, price, cost: row.cost_cents, fair, over, quiet, end: row.end_reason };
    if (values.json) console.log(JSON.stringify(found));
    else
      console.log(
        `${row.id}  ${row.email}  ${found.minutes} min @${price ?? '?'}c  hold billed ${row.hold_seconds}s, replayed ${holdSeconds}s  cost ${row.cost_cents}c, fair ${fair ?? '?'}c, over ${over}c` +
          (quiet.length ? `  quiet ${quiet.map((q) => `${q.seconds}s@${q.from}s`).join(' ')}` : '') +
          (row.end_reason ? `  [${row.end_reason}]` : ''),
      );
    if (values.spans) for (const span of spans) console.log(`  hold ${span.from}s-${span.to}s\n    started by ${span.started.slice(0, 160)}\n    ended by   ${span.ended.slice(0, 160)}`);
  }
  if (values.call || results.length < PAGE) break;
  after = results.at(-1)!.id;
}
if (!values.json) console.log(`\n${calls} calls of a minute or more replayed: ${owed} billed for less hold than the meter now finds, ${owedCents}c in all`);
