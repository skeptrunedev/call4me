import assert from 'node:assert/strict';
import test from 'node:test';
import { writeRecap } from '../src/server/routes/webhooks';
import { calls } from '../src/server/services/calls';
import { d1 } from './sqlite-d1';

const NUMBER = '+14155550111';
const SHOP = '+14155550123';
const OTHER_LINE = '+14155550177';

/**
 * Alice left a voicemail with Rosa Cafe, and a call came in from a number no task went to; the
 * recap model answers with `reply`, and the request it was sent is kept.
 */
async function harness(reply: Record<string, unknown>) {
  const db = d1();
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).run();
  const brief = JSON.stringify({ on_behalf_of: 'Alice', facts: '', flexibility: '', timezone: null, max_minutes: 30 });
  await run(
    `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, outcome, answered_at, created_at) VALUES ('call_task', 'acct_alice', 'outbound', ?, ?, 'Rosa Cafe', 'book a table for two', ?, 'completed', 0, ?, ?, ?)`,
    SHOP,
    NUMBER,
    brief,
    JSON.stringify({ result: 'voicemail', summary: 'left a voicemail' }),
    Date.now() - 120_000,
    Date.now() - 120_000,
  );
  await run(
    `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, callback_tasks, transcript, answered_at, ended_at, created_at) VALUES ('call_in', 'acct_alice', 'inbound', ?, ?, 'incoming call', 'finish an unfinished task, or take a message', ?, 'completed', 0, '["call_task"]', ?, ?, ?, ?)`,
    OTHER_LINE,
    NUMBER,
    brief,
    JSON.stringify([{ role: 'them', text: 'Hi, Rosa Cafe here, returning your call about a table.', at: 1 }]),
    Date.now() - 60_000,
    Date.now() - 1_000,
    Date.now() - 60_000,
  );
  const sent: { input: string; text: { format: { schema: { properties: Record<string, unknown>; required: string[] } } } }[] = [];
  globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
    sent.push(JSON.parse(String(init!.body)));
    return new Response(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(reply) }] }] }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const env = { DB: db, OPENAI_API_KEY: 'test', RECAP_LOG: { record: async () => {} } } as unknown as Env;
  const row = () => db.prepare(`SELECT business, goal, callback_for, json_extract(outcome, '$.result') AS result, outcome FROM calls WHERE id = 'call_in'`).first<Record<string, string | null>>();
  return { db, env, sent, row };
}

test('a call from another line is filed as the callback of the task its caller turned out to be about, and finishing it closes the task', async () => {
  // A business often calls back from a line other than the one we rang; the recap reads which task it was.
  const h = await harness({ result: 'done', summary: 'Rosa Cafe booked a table for two at 7.', details: [], task: 1 });
  await writeRecap(h.env, 'call_in');
  const request = h.sent[0]!;
  assert.match(request.input, /1\. Rosa Cafe: book a table for two/);
  assert.deepEqual(request.text.format.schema.properties.task, { type: 'integer', enum: [0, 1] });
  assert.ok(request.text.format.schema.required.includes('task'));
  const row = (await h.row())!;
  assert.deepEqual({ business: row.business, goal: row.goal, callback_for: row.callback_for, result: row.result }, { business: 'Rosa Cafe', goal: 'book a table for two', callback_for: 'call_task', result: 'done' });
  assert.equal('task' in JSON.parse(row.outcome!), false, 'the outcome keeps only what happened');
  assert.deepEqual(await calls(h.db).openTasks('acct_alice', NUMBER), []);
});

test("a call that wasn't about any open task stays a message, and the task stays open", async () => {
  // call_i6sxvcl2liqbsw7w: a family member trying the line, filed under the store he'd called.
  const h = await harness({ result: 'done', summary: 'A family member called to test the line and left a message.', details: [], task: 0 });
  await writeRecap(h.env, 'call_in');
  const row = (await h.row())!;
  assert.deepEqual({ business: row.business, callback_for: row.callback_for }, { business: 'incoming call', callback_for: null });
  assert.deepEqual((await calls(h.db).openTasks('acct_alice', NUMBER)).map((r) => r.id), ['call_task']);
});

test('a call offered more than 100 open tasks is still filed under the one it was about: D1 binds at most 100 parameters', async () => {
  // A busy line had 114 open tasks (Dec 14, 2026), all offered to an incoming call now.
  const h = await harness({ result: 'done', summary: 'Shop 107 gave the quote.', details: [], task: 108 });
  const ids = ['call_task'];
  for (let i = 0; i < 119; i++) {
    const id = `call_shop${i}`;
    ids.push(id);
    await h.db
      .prepare(`INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, outcome, created_at) VALUES (?, 'acct_alice', 'outbound', ?, ?, ?, 'get a quote', '{}', 'completed', 0, ?, 0)`)
      .bind(id, `+1415556${String(1000 + i)}`, NUMBER, `Shop ${i}`, JSON.stringify({ result: 'voicemail', summary: 'left a voicemail' }))
      .run();
  }
  await h.db.prepare(`UPDATE calls SET callback_tasks = ? WHERE id = 'call_in'`).bind(JSON.stringify(ids)).run();
  const prepare = h.db.prepare.bind(h.db);
  h.db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    const bind = statement.bind.bind(statement);
    statement.bind = (...args: unknown[]) => {
      if (args.length > 100) throw new Error('D1_ERROR: too many SQL variables');
      return bind(...args);
    };
    return statement;
  }) as typeof h.db.prepare;
  await writeRecap(h.env, 'call_in');
  assert.match(h.sent[0]!.input, /^108\. Shop 106: get a quote$/m);
  const row = (await h.row())!;
  assert.deepEqual({ business: row.business, callback_for: row.callback_for }, { business: 'Shop 106', callback_for: 'call_shop106' });
});

test('a call with no open task to offer, or one already filed as a callback, is recapped as before', async () => {
  const none = await harness({ result: 'done', summary: 'took a message', details: [] });
  await none.db.prepare(`UPDATE calls SET callback_tasks = NULL WHERE id = 'call_in'`).run();
  await writeRecap(none.env, 'call_in');
  assert.equal('task' in none.sent[0]!.text.format.schema.properties, false);
  assert.equal((await none.row())!.result, 'done');

  const filed = await harness({ result: 'partial', summary: 'Rosa Cafe asked for a time.', details: [] });
  await filed.db.prepare(`UPDATE calls SET callback_for = 'call_task', business = 'Rosa Cafe', goal = 'book a table for two' WHERE id = 'call_in'`).run();
  await writeRecap(filed.env, 'call_in');
  assert.equal('task' in filed.sent[0]!.text.format.schema.properties, false);
  assert.match(filed.sent[0]!.input, /This was Rosa Cafe calling back/);
  assert.equal((await filed.row())!.callback_for, 'call_task');
});
