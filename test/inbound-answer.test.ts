import assert from 'node:assert/strict';
import test from 'node:test';
import { callStore } from '../src/server/services/call-store';
import { answerInbound } from '../src/server/services/dialer';
import { d1 } from './sqlite-d1';

const NUMBER = '+14155550111';
const CALLER = '+14155550123';

/**
 * An account with a number, a task left on the caller's voicemail, and `balance` cents; Telnyx and
 * the voice session record what reaches them, in order, with what the database held at the time.
 */
async function harness(balance = 1000, opts: { answerFails?: { status: number; detail: string }; rejectFails?: boolean } = {}) {
  const db = d1();
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).run();
  await run(`UPDATE accounts SET display_name = 'Alice' WHERE id = 'acct_alice'`);
  await run(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES ('l1', 'acct_alice', ?, 'topup', 'test:topup', 'card', 0)`, balance);
  await run(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at) VALUES ('n1', 'acct_alice', ?, 'US', 'local', 1, 0, NULL, 'active', 0)`, NUMBER);
  await run(
    `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, outcome, answered_at, created_at) VALUES ('call_task', 'acct_alice', 'outbound', ?, ?, 'Rosa Cafe', 'book a table for two', ?, 'completed', 0, ?, ?, ?)`,
    CALLER,
    NUMBER,
    JSON.stringify({ on_behalf_of: 'Alice', facts: 'party of 2', flexibility: 'any evening', timezone: null, max_minutes: 30 }),
    JSON.stringify({ result: 'voicemail', summary: 'left a voicemail' }),
    Date.now() - 60_000,
    Date.now() - 60_000,
  );
  const events: string[] = [];
  const held = async () => (await db.prepare(`SELECT COUNT(*) AS n FROM ledger WHERE kind = 'hold'`).first<{ n: number }>())!.n;
  const rows = async () => (await db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE direction = 'inbound'`).first<{ n: number }>())!.n;
  let setup: Record<string, unknown> | null = null;
  globalThis.fetch = (async (input: string | URL) => {
    const action = new URL(String(input)).pathname.split('/').pop()!;
    events.push(`telnyx ${action} (holds ${await held()}, rows ${await rows()})`);
    if (opts.answerFails && action === 'answer') {
      return new Response(JSON.stringify({ errors: [{ detail: opts.answerFails.detail }] }), { status: opts.answerFails.status, headers: { 'content-type': 'application/json' } });
    }
    return opts.rejectFails && action === 'reject'
      ? new Response(JSON.stringify({ errors: [{ code: '90018', detail: 'Call has already ended' }] }), { status: 422, headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify({ data: {} }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const session = {
    fetch: async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/setup') setup = JSON.parse(String(init!.body));
      events.push(`session ${path}`);
      return new Response('ok');
    },
  };
  const env = {
    DB: db,
    PRICE_PER_MINUTE_CENTS: '25',
    TELNYX_API_KEY: 'test',
    STREAM_SECRET: 'secret',
    VOICE_HOST: 'voice.example',
    VOICE_SESSION: { idFromName: (n: string) => n, get: () => session },
  } as unknown as Env;
  const answer = (from = CALLER, to = NUMBER) => answerInbound(env, 'https://call4.me', { controlId: 'v3:ringing', from, to });
  const inbound = () => db.prepare(`SELECT id, status, hold_cents, business FROM calls WHERE direction = 'inbound'`).first<{ id: string; status: string; hold_cents: number; business: string }>();
  const balanceCents = async () => (await db.prepare(`SELECT SUM(amount_cents) AS b FROM ledger`).first<{ b: number }>())!.b;
  return { db, run, events, answer, inbound, balanceCents, setup: () => setup };
}

test('a hold another call won between the reads and the hold is refused, with no row', async () => {
  const h = await harness(30);
  // A second call holds the credits in the moment between this one reading the balance and holding it.
  const batch = h.db.batch.bind(h.db);
  h.db.batch = (async (statements: (D1PreparedStatement & { sql: string })[]) => {
    if (statements.some((s) => s.sql.includes('INSERT OR IGNORE INTO ledger'))) {
      await h.run(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES ('l2', 'acct_alice', -25, 'hold', 'hold:call_other', 'other', 0)`);
    }
    return batch(statements);
  }) as typeof h.db.batch;
  await h.answer();
  assert.deepEqual(h.events, ['session /preconnect', 'telnyx reject (holds 1, rows 0)', 'session /ended']);
  assert.equal(await h.inbound(), null);
});

test("a callback hears only the calls it has shown are its own: the ones placed to its number are marked, and the rest kept private", async () => {
  // Rubin's line listed his delivery to the resort he was staying at to a caller who never said who
  // they were, asked "you tell me which inquiries" (call_bjcgd7fppa5bi1va).
  const h = await harness();
  await h.run(
    `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, answered_at, created_at) VALUES ('call_resort', 'acct_alice', 'outbound', '+17325550100', ?, 'Ocean Place Resort', 'ask about a delivery to the room tonight', '{}', 'completed', 0, ?, ?)`,
    NUMBER,
    Date.now() - 30_000,
    Date.now() - 30_000,
  );
  await h.answer();
  const instructions = String(h.setup()!.instructions);
  assert.match(instructions, /^- \d{4}-\d{2}-\d{2}, to the number calling you now: called Rosa Cafe/m);
  assert.match(instructions, /^- \d{4}-\d{2}-\d{2}: called Ocean Place Resort/m);
  assert.match(instructions, /## Task 1: Rosa Cafe, for Alice \(called \d{4}-\d{2}-\d{2}, to the number calling you now\)/);
  assert.match(instructions, /# Never give away Alice's business[\s\S]*# Unfinished tasks\nThis caller is calling from the number task 1 went to/);

  const stranger = await harness();
  await stranger.answer('+14155550199');
  assert.doesNotMatch(String(stranger.setup()!.instructions), /, to the number calling you now/);
});

test("a callback follows the user's updates from the call it returns, in order, over that call's brief", async () => {
  // The business calling back about call_te0h1w0cd9m2mv19 was asked to cancel all three cards, never
  // told the user's "send the cards now if possible, cancel only if not" (call_0xo0gobhdkpaoa5k).
  const h = await harness();
  await callStore(h.db).addUpdate('call_task', 'make it three people, not two');
  await callStore(h.db).addUpdate('call_task', 'only Friday works now');
  await h.answer();
  const setup = h.setup()!;
  assert.match(String(setup.instructions), /Task: book a table for two\nUpdates from Alice, sent during that call, newest last\.[^\n]*\n- make it three people, not two\n- only Friday works now\nLast time: left a voicemail/);
  assert.match(String(setup.backOffice), /Updates from Alice [^\n]*: \(1\) make it three people, not two \(2\) only Friday works now/);
});

test("a callback without zero data retention hears nothing of a call made with it: not its summary, not its business's name", async () => {
  // No open task, so the line names the caller from the last call placed to their number.
  const finished = JSON.stringify({ result: 'done', summary: 'booked for Friday' });
  const h = await harness();
  await h.run(`UPDATE calls SET outcome = ? WHERE id = 'call_task'`, finished);
  await h.run(
    `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, outcome, answered_at, created_at, zdr) VALUES ('call_private', 'acct_alice', 'outbound', ?, ?, 'Northside Clinic', 'ask about the biopsy results', '{}', 'completed', 0, ?, ?, ?, 1)`,
    '+14155550199',
    NUMBER,
    JSON.stringify({ result: 'done', summary: 'The biopsy results are ready to pick up.' }),
    Date.now() - 30_000,
    Date.now() - 30_000,
  );
  await h.answer('+14155550199');
  const row = (await h.inbound())!;
  assert.equal(row.business, 'incoming call');
  assert.doesNotMatch(String(h.setup()!.instructions), /Northside|biopsy/);

  // The same call without zero data retention is one the line knows about, as before.
  const open = await harness();
  await open.run(`UPDATE calls SET outcome = ? WHERE id = 'call_task'`, finished);
  await open.run(
    `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, outcome, answered_at, created_at) VALUES ('call_private', 'acct_alice', 'outbound', ?, ?, 'Northside Clinic', 'ask about the biopsy results', '{}', 'completed', 0, ?, ?, ?)`,
    '+14155550199',
    NUMBER,
    JSON.stringify({ result: 'done', summary: 'The biopsy results are ready to pick up.' }),
    Date.now() - 30_000,
    Date.now() - 30_000,
  );
  await open.answer('+14155550199');
  assert.equal((await open.inbound())!.business, 'Northside Clinic');
  assert.match(String(open.setup()!.instructions), /Northside Clinic/);
});
