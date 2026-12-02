/**
 * Replays the repeat guard (src/server/voice/repeat-guard.ts) over finished calls: which of our
 * caller's sentences would have come back to it as "you've now said this twice", and how often each
 * was said in all. A line said over and over is a loop the note would have broken; one said twice
 * to two people (an introduction after a transfer) is what the note leaves room for.
 *
 *   npx tsx scripts/replay-repeat-guard.ts [--days 7] [--call call_abc]
 *
 * Reads production's D1, never zero data retention calls. What it prints is call content: read it
 * in the terminal, don't paste it anywhere.
 */
import { parseArgs } from 'node:util';
import { RepeatGuard } from '../src/server/voice/repeat-guard';
import { cliD1 } from './d1-cli';

const { values } = parseArgs({ options: { days: { type: 'string', default: '7' }, call: { type: 'string' } } });
const days = Number(values.days);
if (!(days > 0 && days <= 31)) throw new Error('--days takes 1 to 31');
const db = cliD1();
const PAGE = 100;

const bare = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

let calls = 0;
let flagged = 0;
let lines = 0;
for (let after = ''; ; ) {
  const { results } = values.call
    ? await db.prepare(`SELECT id, transcript FROM calls WHERE id = ? AND zdr = 0`).bind(values.call).all<{ id: string; transcript: string | null }>()
    : await db
        .prepare(`SELECT id, transcript FROM calls WHERE zdr = 0 AND answered_at IS NOT NULL AND transcript IS NOT NULL AND created_at > ? AND id > ? ORDER BY id LIMIT ${PAGE}`)
        .bind(Date.now() - days * 24 * 60 * 60_000, after)
        .all<{ id: string; transcript: string | null }>();
  for (const { id, transcript } of results) {
    const caller = (JSON.parse(transcript ?? '[]') as { role: string; text: string }[]).filter((l) => l.role === 'caller').map((l) => l.text);
    if (!caller.length) continue;
    calls++;
    const guard = new RepeatGuard();
    const found = caller.flatMap((text) => guard.caller(text) ?? []);
    if (!found.length) continue;
    flagged++;
    const all = bare(caller.join(' '));
    for (const line of found) {
      lines++;
      const times = all.split(bare(line)).length - 1;
      console.log(`${id}  said ${times}x  ${line.slice(0, 140)}`);
    }
  }
  if (values.call || results.length < PAGE) break;
  after = results.at(-1)!.id;
}
console.log(`\n${calls} calls with our caller speaking in the last ${values.call ? '(one call)' : `${days} days`}: ${flagged} would have had a note, ${lines} notes in all`);
