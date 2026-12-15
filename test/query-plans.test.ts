import assert from 'node:assert/strict';
import test from 'node:test';
import { settleLost } from '../src/server/services/dialer';
import { usageTotals } from '../src/server/services/stats';
import { purgeZdrCalls } from '../src/server/services/zdr';
import { d1 } from './sqlite-d1';

/**
 * D1 runs one query at a time per database, so a query that reads every call holds up every other
 * request while it runs, and for longer as calls pile up. On Dec 15, 2026 at 6:02 AM PT D1 refused
 * requests as overloaded; its query insights for the week showed the footer's usage totals and the
 * zero data retention purge each reading all ~17,000 calls, transcripts and all, about 0.1s a time,
 * on every page and every minute. The queries that run that often have to find their calls through
 * an index.
 */
function recording() {
  const db = d1();
  const reads: string[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (/^\s*SELECT\b/i.test(sql) && /\bFROM calls\b/.test(sql)) reads.push(sql);
    return prepare(sql);
  }) as typeof db.prepare;
  return { db, reads };
}

/** How SQLite plans to read `sql`, one step per line. */
async function plan(db: D1Database, sql: string): Promise<string[]> {
  const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>();
  return results.map((r) => r.detail);
}

test('the queries run on every page and every minute find calls through an index instead of reading every call', async () => {
  const { db, reads } = recording();
  const env = { DB: db, TELNYX_API_KEY: 'test', PRICE_PER_MINUTE_CENTS: '25' } as unknown as Env;
  await usageTotals(db);
  await purgeZdrCalls(env);
  await settleLost(env);
  assert.equal(reads.length, 3, reads.join('\n'));
  const [footer, purge, sweep] = await Promise.all(reads.map((sql) => plan(db, sql)));
  // A search on "telnyx_call_control_id IS NOT NULL" still visits nearly every call, so the footer
  // (every page) must count from an index holding all it reads, never touching a call's row.
  assert.deepEqual(footer, ['SEARCH calls USING COVERING INDEX calls_usage (telnyx_call_control_id>?)']);
  // The purge (every minute) reads only the partial indexes of calls still to purge, and the
  // lost-call sweep (every 15 minutes) only the calls in a live status.
  assert.ok(purge.some((d) => d.includes('USING INDEX calls_zdr_pending')) && purge.some((d) => d.includes('USING INDEX calls_delete_pending')), purge.join('\n'));
  assert.ok(sweep.some((d) => d.startsWith('SEARCH calls USING INDEX calls_status (status=?')), sweep.join('\n'));
  for (const steps of [footer, purge, sweep]) assert.ok(!steps.some((d) => /^SCAN calls\b/.test(d)), steps.join('\n'));
});
