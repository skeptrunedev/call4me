import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import type { AppEnv } from '../src/server/lib/context';
import { sha256Hex } from '../src/server/lib/keys';
import { callRoutes } from '../src/server/routes/calls';
import { d1 } from './sqlite-d1';

const KEY = `cb_live_${'b'.repeat(32)}`;

test('GET /api/calls resolves an API key and lists calls/schedules in one fast path', async () => {
  const db = d1();
  await db.prepare(`UPDATE accounts SET key_hash = ? WHERE id = 'acct_alice'`).bind(await sha256Hex(KEY)).run();
  const insertCall = (id: string, createdAt: number, transcript: string) =>
    db
      .prepare(
        `INSERT INTO calls (id, account_id, direction, to_number, business, goal, brief, status, outcome, transcript, created_at, answered_at, hangup_source, end_reason)
         VALUES (?, 'acct_alice', 'outbound', '+14155550123', 'Rosa', 'hours', '{}', 'completed', NULL, ?, ?, ?, 'caller', 'done')`,
      )
      .bind(id, transcript, createdAt, createdAt + 100)
      .run();
  await insertCall('call_1', 1000, JSON.stringify([{ role: 'caller', text: 'hello', at: 1 }]));
  await insertCall('call_2', 2000, JSON.stringify([{ role: 'them', text: 'hi', at: 2 }]));
  await insertCall('call_3', 3000, JSON.stringify([{ role: 'them', text: 'bye', at: 3 }]));
  await db
    .prepare(`INSERT INTO scheduled_calls (id, account_id, call_at, to_number, business, goal, input, surface, status, created_at)
              VALUES ('sched_1', 'acct_alice', 9000, '+14155550124', 'Rosa', 'hours', '{}', 'agents', 'pending', 0)`)
    .run();
  const app = new Hono<AppEnv>();
  app.route('/', callRoutes);
  const env = { DB: db, BETTER_AUTH_SECRET: 'secret' } as unknown as Env;
  const get = (query = '') => app.request(`https://call4.me/api/calls${query}`, { headers: { authorization: `Bearer ${KEY}` } }, env);

  const page = await get('?limit=2');
  assert.equal(page.status, 200);
  const body = (await page.json()) as { calls: { id: string; transcript?: unknown; ended: string }[]; scheduled: { id: string }[]; next_before: string | null };
  assert.deepEqual(body.calls.map((c) => c.id), ['call_3', 'call_2']);
  assert.equal(body.calls[0].transcript, undefined);
  assert.match(body.calls[0].ended, /^call4me hung up/);
  assert.doesNotMatch(body.calls[0].ended, /No speech/);
  assert.equal(body.scheduled[0].id, 'sched_1');
  assert.equal(body.next_before, 'call_2');

  const older = await get('?limit=2&before=call_2');
  assert.equal(older.status, 200);
  const olderBody = (await older.json()) as { calls: { id: string; ended: string }[]; next_before: string | null };
  assert.deepEqual(olderBody.calls.map((c) => c.id), ['call_1']);
  assert.match(olderBody.calls[0].ended, /No speech ever came through/);
  assert.equal(olderBody.next_before, null);

  assert.equal((await app.request('https://call4.me/api/calls?before=nope', { headers: { authorization: `Bearer ${KEY}` } }, env)).status, 404);
  assert.equal((await app.request('https://call4.me/api/calls', { headers: { authorization: 'Bearer wrong' } }, env)).status, 401);
});
