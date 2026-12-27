/**
 * Replays the number guard (src/server/voice/number-guard.ts) over finished outgoing calls: which
 * numbers our caller read out would have come back to it as "you said that with a digit missing",
 * and which they read back that it would have been told to correct ("they"), what was said, and the
 * number from its task that the reading was judged against. A fire where the words hold the right
 * digits in an order the guard didn't follow is a false alarm; one a digit short is the slip the
 * guard exists for.
 *
 *   npx tsx scripts/replay-number-guard.ts [--days 7] [--call call_abc]
 *
 * The task's numbers come from the stored brief, where secrets are masked, so a secret the caller
 * read is never judged here, though it is live. Incoming calls are skipped: their numbers come from
 * the account's open tasks at the time of the call, which the call row doesn't keep.
 *
 * Reads production's D1, never zero data retention calls. What it prints is call content: read it
 * in the terminal, don't paste it anywhere.
 */
import { parseArgs } from 'node:util';
import { NumberGuard, numbersToRead } from '../src/server/voice/number-guard';
import { cliD1 } from './d1-cli';

const { values } = parseArgs({ options: { days: { type: 'string', default: '7' }, call: { type: 'string' } } });
const days = Number(values.days);
if (!(days > 0 && days <= 31)) throw new Error('--days takes 1 to 31');
const db = cliD1();
const PAGE = 100;

interface Row {
  id: string;
  goal: string;
  brief: string;
  from_number: string | null;
  transcript: string | null;
}
const COLUMNS = `id, goal, brief, from_number, transcript`;

let calls = 0;
let flagged = 0;
let fires = 0;
let readBacks = 0;
for (let after = ''; ; ) {
  const { results } = values.call
    ? await db.prepare(`SELECT ${COLUMNS} FROM calls WHERE id = ? AND zdr = 0 AND direction = 'outbound'`).bind(values.call).all<Row>()
    : await db
        .prepare(`SELECT ${COLUMNS} FROM calls WHERE zdr = 0 AND direction = 'outbound' AND answered_at IS NOT NULL AND transcript IS NOT NULL AND created_at > ? AND id > ? ORDER BY id LIMIT ${PAGE}`)
        .bind(Date.now() - days * 24 * 60 * 60_000, after)
        .all<Row>();
  for (const row of results) {
    const lines = (JSON.parse(row.transcript ?? '[]') as { role: string; text: string }[]).filter((l) => l.role === 'caller' || l.role === 'them');
    if (!lines.some((l) => l.role === 'caller')) continue;
    calls++;
    const brief = JSON.parse(row.brief) as { facts?: string | null; flexibility?: string | null; callback_number?: string | null };
    const callback = brief.callback_number ?? row.from_number;
    const guard = new NumberGuard(numbersToRead([row.goal, brief.facts, brief.flexibility], callback ? [callback] : []));
    const found = lines.flatMap((l) => (l.role === 'caller' ? guard.caller(l.text) : guard.them(l.text)).map((miss) => ({ ...miss, line: l.text })));
    if (!found.length) continue;
    flagged++;
    for (const { said, number, by, line } of found) {
      fires++;
      if (by === 'them') readBacks++;
      console.log(`${row.id}  ${by === 'them' ? 'they read back' : 'said'} ${said} for ${number}  in: ${line.slice(0, 160)}`);
    }
  }
  if (values.call || results.length < PAGE) break;
  after = results.at(-1)!.id;
}
console.log(`\n${calls} outgoing calls with our caller speaking in the last ${values.call ? '(one call)' : `${days} days`}: ${flagged} would have had a correction, ${fires} in all, ${readBacks} of them for a number they read back`);
