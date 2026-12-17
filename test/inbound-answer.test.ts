import assert from 'node:assert/strict';
import test from 'node:test';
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

test("a callback's voice session is reached before anything is read, and we pick up once it prewarmed, with credits held and the row written", async () => {
  // Prod callers hung up 3.0s and 3.4s into the ringing while we took 2.5-3.9s to pick up.
  const h = await harness();
  let eventsAtFirstBatch = -1;
  const batch = h.db.batch.bind(h.db);
  h.db.batch = (async (statements: D1PreparedStatement[]) => {
    if (eventsAtFirstBatch < 0) eventsAtFirstBatch = h.events.length;
    return batch(statements);
  }) as typeof h.db.batch;
  await h.answer();
  assert.equal(eventsAtFirstBatch, 1, 'only the preconnect went out before the first batch read');
  assert.deepEqual(h.events, ['session /preconnect', 'session /setup', 'session /prewarm', 'telnyx answer (holds 1, rows 1)']);
  const row = (await h.inbound())!;
  assert.equal(row.status, 'dialing');
  assert.equal(row.business, 'Rosa Cafe');
  // 30 minutes at 25 cents: the callback default, held up front.
  assert.equal(row.hold_cents, 750);
  assert.equal(await h.balanceCents(), 250);
  const setup = h.setup()!;
  assert.equal(setup.callId, row.id);
  assert.equal(setup.answering, true);
  assert.equal(setup.maxSeconds, 30 * 60);
  assert.match(String(setup.instructions), /Rosa Cafe/);
});

test("nobody is watching a call that comes in, so its questions for the user are saved without holding whoever called", async () => {
  // Five Five Five East called back about a private dining booking and asked for an email; the
  // question waited the two minutes for an answer nobody was there to give, the caller went quiet,
  // and she hung up before it gave up (call_7zalwing5sohmu6t, Dec 16). In the 60 days before, 3 of
  // 97 questions asked on incoming calls were ever answered, and 55 calls ended with whoever called
  // hanging up while one was still waiting.
  const h = await harness();
  await h.answer();
  assert.equal(h.setup()!.unattended, true);
});

test('a caller from no account, or a blocked one, is refused, and the socket dialed for it closes', async () => {
  const stranger = await harness();
  await stranger.answer(CALLER, '+14155550000');
  assert.deepEqual(stranger.events, ['session /preconnect', 'telnyx reject (holds 0, rows 0)', 'session /ended']);

  const blocked = await harness();
  await blocked.run(`INSERT INTO blocked_numbers (number, reason, created_at) VALUES (?, 'spam', 0)`, CALLER);
  await blocked.answer();
  assert.deepEqual(blocked.events, ['session /preconnect', 'telnyx reject (holds 0, rows 0)', 'session /ended']);
});

test("an account that turned off incoming calls turns every one away, its owner's own phone too, before any hold or row", async () => {
  const business = await harness();
  await business.run(`UPDATE accounts SET answer_calls = 0 WHERE id = 'acct_alice'`);
  await business.answer();
  assert.deepEqual(business.events, ['session /preconnect', 'telnyx reject (holds 0, rows 0)', 'session /ended']);
  assert.equal(await business.balanceCents(), 1000);

  const owner = await harness();
  await owner.run(`UPDATE accounts SET answer_calls = 0 WHERE id = 'acct_alice'`);
  await owner.run(`INSERT INTO profiles (account_id, fields, updated_at) VALUES ('acct_alice', ?, 0)`, JSON.stringify({ phone: '+1 415 555 0199' }));
  await owner.answer('+14155550199');
  assert.deepEqual(owner.events, ['session /preconnect', 'telnyx reject (holds 0, rows 0)', 'session /ended']);
});

test('a balance under a minute is refused before any hold or row, and the socket dialed for it closes', async () => {
  const h = await harness(20);
  await h.answer();
  assert.deepEqual(h.events, ['session /preconnect', 'telnyx reject (holds 0, rows 0)', 'session /ended']);
  assert.equal(await h.balanceCents(), 20);
});

test('a call turned away for the balance is recorded for the add-credits email, even while a call in progress holds the credits', async () => {
  // yshrestha88's number was called twice at $0.21 (Dec 2): the callers heard ringing, and nothing
  // reached the owner until their ChatGPT tried a call of its own 48 minutes later.
  const refusal = async (h: Awaited<ReturnType<typeof harness>>) => ({
    ...(await h.db.prepare(`SELECT low_balance_refused_at AS refused, low_balance_inbound_at AS inbound FROM accounts WHERE id = 'acct_alice'`).first<{ refused: number | null; inbound: number | null }>()),
  });
  const broke = await harness(20);
  const before = Date.now();
  await broke.answer();
  const r = await refusal(broke);
  assert.ok(r.refused! >= before && r.inbound === r.refused, 'recorded as an incoming call refused for the balance');
  // Credits held by a call still going may come back when it ends, or be spent by it (pstatev94,
  // Dec 10): recorded either way, and the email waits for the call to end (services/low-balance.ts).
  const busy = await harness(20);
  await busy.run(`INSERT INTO calls (id, account_id, direction, to_number, business, goal, brief, status, hold_cents, created_at) VALUES ('call_live', 'acct_alice', 'outbound', '+14155550199', 'Kaiser', 'refill', '{}', 'in_progress', 500, 0)`);
  const busyBefore = Date.now();
  await busy.answer();
  const b = await refusal(busy);
  assert.ok(b.refused! >= busyBefore && b.inbound === b.refused, 'recorded while a call holds the credits');
  // A caller turned away for another reason is not the balance's doing.
  const off = await harness(1000);
  await off.run(`UPDATE accounts SET answer_calls = 0 WHERE id = 'acct_alice'`);
  await off.answer();
  assert.deepEqual(await refusal(off), { refused: null, inbound: null });
});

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

test('a voice deploy in progress refuses the call before pickup and releases its hold', async () => {
  const h = await harness();
  await h.run(`INSERT INTO voice_deploys (id, locked_until) VALUES (1, ?)`, Date.now() + 120_000);
  await h.answer();
  assert.deepEqual(h.events, ['session /preconnect', 'telnyx reject (holds 1, rows 1)', 'session /ended']);
  const row = (await h.inbound())!;
  assert.equal(row.status, 'failed');
  assert.equal(await h.balanceCents(), 1000);
});

test("a call that can't be answered fails, releases its hold and ends its voice session", async () => {
  const h = await harness(1000, { answerFails: { status: 500, detail: 'Internal server error' } });
  await h.answer();
  assert.deepEqual(h.events, ['session /preconnect', 'session /setup', 'session /prewarm', 'telnyx answer (holds 1, rows 1)', 'session /ended']);
  assert.equal((await h.inbound())!.status, 'failed');
  assert.equal(await h.balanceCents(), 1000);
});

test('a caller who hangs up while we pick up is a missed call, not a failure, and costs nothing', async () => {
  // 11 of 528 incoming calls in the 30 days to Dec 16 (call_iaiohgpnpln7pscv among them): the caller
  // hung up within 2s of ringing, Telnyx refused the answer as no longer active, and the call was
  // recorded as failed with that refusal for its error, as if we had broken.
  const h = await harness(1000, { answerFails: { status: 422, detail: "This call is no longer active and can't receive commands." } });
  await h.answer();
  assert.deepEqual(h.events, ['session /preconnect', 'session /setup', 'session /prewarm', 'telnyx answer (holds 1, rows 1)', 'session /ended']);
  const row = await h.db.prepare(`SELECT status, error, cost_cents FROM calls WHERE direction = 'inbound'`).first<{ status: string; error: string | null; cost_cents: number }>();
  assert.deepEqual({ ...row }, { status: 'no_answer', error: null, cost_cents: 0 });
  assert.equal(await h.balanceCents(), 1000);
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

test("a call from a number no task went to is offered the open task, never filed under it before anyone speaks", async () => {
  // call_i6sxvcl2liqbsw7w (Dec 13, 2026): a customer's wife rang his line to try it and was answered
  // and filed as the electronics store he'd called two weeks before, his one open task. Its recap was
  // then judged against that store's task: "not_possible".
  const h = await harness();
  await h.answer('+14155550188');
  const row = (await h.db.prepare(`SELECT business, goal, callback_for, callback_tasks FROM calls WHERE direction = 'inbound'`).first<Record<string, unknown>>())!;
  assert.deepEqual({ ...row }, { business: 'incoming call', goal: 'finish an unfinished task, or take a message', callback_for: null, callback_tasks: '["call_task"]' });
  const instructions = String(h.setup()!.instructions);
  assert.match(instructions, /# Unfinished tasks\nThe caller may be calling back about one of these: once they say who they are, work out which\./);
  assert.match(instructions, /## Task 1: Rosa Cafe/);

  // From the number the task went to, it is that task's callback from the start.
  const theirs = await harness();
  await theirs.answer();
  const matched = (await theirs.db.prepare(`SELECT business, callback_for, callback_tasks FROM calls WHERE direction = 'inbound'`).first<Record<string, unknown>>())!;
  assert.deepEqual({ ...matched }, { business: 'Rosa Cafe', callback_for: 'call_task', callback_tasks: '["call_task"]' });
});

/** Open tasks: a voicemail left `daysAgo` days ago on `line`, to `to`. */
async function openTask(h: Awaited<ReturnType<typeof harness>>, id: string, business: string, to: string, daysAgo: number, line = NUMBER, zdr = 0) {
  const at = Date.now() - daysAgo * 86_400_000;
  await h.run(
    `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, outcome, answered_at, created_at, zdr) VALUES (?, 'acct_alice', 'outbound', ?, ?, ?, ?, ?, 'completed', 0, ?, ?, ?, ?)`,
    id,
    to,
    line,
    business,
    `get a quote from ${business}`,
    JSON.stringify({ on_behalf_of: 'Alice', facts: `${business} account 4417`, flexibility: 'any weekday', timezone: null, max_minutes: 30 }),
    JSON.stringify({ result: 'voicemail', summary: 'left a voicemail' }),
    at,
    at,
    zdr,
  );
}

test('a call to a busy line can reach every open task on it, not only the three newest, however many tasks newer on other lines', async () => {
  // call_nmkemvpviz1uoza8 (Dec 14, 2026): a business called back about a quote it was asked for three
  // days before, 42nd of the line's 114 open tasks. The line heard only its three newest, and those
  // came out of the account's 20 newest across all its lines, so it took a message.
  const h = await harness();
  for (let i = 0; i < 24; i++) await openTask(h, `call_other${i}`, `Other Line Shop ${i}`, `+1415555${String(1000 + i)}`, 0.5, '+14155550177');
  await openTask(h, 'call_bay', 'Bay Dental', '+14155550201', 1);
  await openTask(h, 'call_bakery', 'Corner Bakery', '+14155550202', 2);
  await openTask(h, 'call_pine', 'Pine Vet', '+14155550203', 3);
  await openTask(h, 'call_elm', 'Elm Street Electric', '+14155550204', 5);
  // An older voicemail to the same office is the same task.
  await openTask(h, 'call_elm_first', 'Elm Street Electric', '+14155550204', 6);
  await h.answer('+14155550188');

  const row = (await h.db.prepare(`SELECT callback_for, callback_tasks FROM calls WHERE direction = 'inbound'`).first<{ callback_for: string | null; callback_tasks: string }>())!;
  assert.equal(row.callback_for, null);
  assert.deepEqual(JSON.parse(row.callback_tasks), ['call_task', 'call_bay', 'call_bakery', 'call_pine', 'call_elm']);

  const setup = h.setup()!;
  // The line is told the three newest in full, and only that it can have more looked up.
  const instructions = String(setup.instructions);
  assert.match(instructions, /## Task 1: Rosa Cafe[\s\S]*## Task 2: Bay Dental[\s\S]*## Task 3: Corner Bakery/);
  assert.doesNotMatch(instructions, /## Task \d+: (Pine Vet|Elm Street Electric)|Other Line Shop/);
  assert.match(instructions, /# Other unfinished tasks\n[\s\S]*say "One sec, let me pull that up\." and hand off/);
  // Its back office has the rest by name, to bring up the one the caller is about.
  const backOffice = String(setup.backOffice);
  assert.match(backOffice, /^4\. Pine Vet \(called \d{4}-\d{2}-\d{2}\): get a quote from Pine Vet$/m);
  assert.match(backOffice, /^5\. Elm Street Electric \(called \d{4}-\d{2}-\d{2}\): get a quote from Elm Street Electric$/m);
  assert.match(backOffice, /call open_task with its number/);
  assert.deepEqual(setup.taskLookup, { first: 4, ids: ['call_pine', 'call_elm'] });

  // With three or fewer, there is nothing to look up.
  const few = await harness();
  await openTask(few, 'call_bay', 'Bay Dental', '+14155550201', 1);
  await few.answer('+14155550188');
  assert.equal(few.setup()!.taskLookup, undefined);
  assert.doesNotMatch(String(few.setup()!.instructions), /# Other unfinished tasks/);
  assert.doesNotMatch(String(few.setup()!.backOffice), /open_task/);
});

test("a task placed with zero data retention is offered for look-up only on a callback that has it too", async () => {
  // A callback without it is kept and monitored: it hears nothing of a private task, not even its business's name.
  const kept = await harness();
  for (const [id, name, days] of [['call_bay', 'Bay Dental', 1], ['call_bakery', 'Corner Bakery', 2], ['call_pine', 'Pine Vet', 3]] as const) {
    await openTask(kept, id, name, `+1415555020${days}`, days);
  }
  await openTask(kept, 'call_clinic', 'Northside Clinic', '+14155550209', 4, NUMBER, 1);
  await kept.answer('+14155550188');
  assert.equal(kept.setup()!.zdr, false);
  assert.doesNotMatch(String(kept.setup()!.backOffice), /Northside/);
  const offered = (await kept.db.prepare(`SELECT callback_tasks FROM calls WHERE direction = 'inbound'`).first<{ callback_tasks: string }>())!;
  assert.deepEqual(JSON.parse(offered.callback_tasks), ['call_task', 'call_bay', 'call_bakery', 'call_pine']);

  const private_ = await harness();
  await private_.run(`UPDATE accounts SET zdr = 1 WHERE id = 'acct_alice'`);
  for (const [id, name, days] of [['call_bay', 'Bay Dental', 1], ['call_bakery', 'Corner Bakery', 2], ['call_pine', 'Pine Vet', 3]] as const) {
    await openTask(private_, id, name, `+1415555020${days}`, days);
  }
  await openTask(private_, 'call_clinic', 'Northside Clinic', '+14155550209', 4, NUMBER, 1);
  await private_.answer('+14155550188');
  assert.match(String(private_.setup()!.backOffice), /^5\. Northside Clinic/m);
});

test('a callback that may finish a task placed with zero data retention gets it too: 1.5x, not recorded, never monitored', async () => {
  const bodies: Record<string, unknown>[] = [];
  const answerBodies = (h: Awaited<ReturnType<typeof harness>>) => {
    const recorded = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      if (String(input).endsWith('/answer')) bodies.push(JSON.parse(String(init!.body)));
      return recorded(input, init);
    }) as typeof fetch;
    return h;
  };
  const kept = answerBodies(await harness());
  await kept.answer();
  const normal = (await kept.db.prepare(`SELECT zdr, hold_cents FROM calls WHERE direction = 'inbound'`).first<{ zdr: number; hold_cents: number }>())!;
  assert.deepEqual({ ...normal }, { zdr: 0, hold_cents: 750 });
  assert.equal(kept.setup()!.zdr, false);
  assert.equal(bodies[0]!.record, 'record-from-answer');

  const h = answerBodies(await harness());
  await h.run(`UPDATE calls SET zdr = 1 WHERE id = 'call_task'`);
  await h.answer();
  const row = (await h.db.prepare(`SELECT zdr, hold_cents, callback_for FROM calls WHERE direction = 'inbound'`).first<{ zdr: number; hold_cents: number; callback_for: string }>())!;
  // $10 covers 26 minutes at 38 cents.
  assert.deepEqual({ ...row }, { zdr: 1, hold_cents: 26 * 38, callback_for: 'call_task' });
  assert.equal(h.setup()!.zdr, true);
  assert.equal(h.setup()!.pricePerMinuteCents, 38);
  assert.equal('record' in bodies[1]!, false);
});

test("a callback the balance covers only at the standard price is turned away when its task had zero data retention", async () => {
  const h = await harness(30);
  await h.run(`UPDATE calls SET zdr = 1 WHERE id = 'call_task'`);
  await h.answer();
  assert.equal(await h.inbound(), null);
  assert.deepEqual(h.events.filter((e) => e.startsWith('telnyx')), ['telnyx reject (holds 0, rows 0)']);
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

test('a callback about a task whose call named someone to join rings them, not the owner', async () => {
  const h = await harness();
  await h.run(`INSERT INTO profiles (account_id, fields, updated_at) VALUES ('acct_alice', ?, 0)`, JSON.stringify({ phone: '+1 415 555 0199' }));
  await h.run(`UPDATE calls SET brief = json_set(brief, '$.connect_number', '+17145550199', '$.connect_name', 'Sam Lee') WHERE id = 'call_task'`);
  await h.answer();
  const setup = h.setup()!;
  assert.deepEqual([(setup.person as { phone: string }).phone, (setup.person as { name: string }).name], ['+17145550199', 'Sam Lee']);
  assert.match(String(setup.instructions), /insist on speaking to Alice or Sam Lee directly\. Say "one sec" and hand off: Sam Lee joins in Alice's place\./);
  assert.match(String(setup.instructions), /ring Sam Lee and patch them into this call/);
});

test("an owner with no phone to ring is never offered: the line says they can't join, and the back office never rings", async () => {
  // call_fs6ise7lblkcs2xo (Dec 2, 2026): a dealer insisted on the owner, who had no phone saved. The
  // line said "I'm getting William Mitchell now", connect_person found no number to ring, and it
  // stalled on "still waiting" for two minutes. Placed calls already knew (ownerReachable).
  const h = await harness();
  await h.answer();
  const setup = h.setup()!;
  assert.match(String(setup.instructions), /Never delegate to bring Alice onto the call: there is no phone to ring them on\./);
  assert.doesNotMatch(String(setup.instructions), /ring Alice and patch them into this call/);
  assert.match(String(setup.backOffice), /Never use connect_person: there is no phone to ring Alice on\./);

  const reachable = await harness();
  await reachable.run(`INSERT INTO profiles (account_id, fields, updated_at) VALUES ('acct_alice', ?, 0)`, JSON.stringify({ phone: '+1 415 555 0199' }));
  await reachable.answer();
  assert.match(String(reachable.setup()!.instructions), /ring Alice and patch them into this call/);
  assert.doesNotMatch(String(reachable.setup()!.backOffice), /Never use connect_person/);
});

test('a caller who hangs up before we can turn them away is still recorded for the add-credits email', async () => {
  // grigsbym06's number (Dec 15): the caller was gone by the time we rejected, Telnyx answered 422,
  // and the throw skipped recording the refusal, so no email could tell the owner someone called.
  // The webhook failed too, Telnyx sent it twice more, and the refusal was logged three times.
  const h = await harness(20, { rejectFails: true });
  await h.answer();
  assert.deepEqual(h.events, ['session /preconnect', 'telnyx reject (holds 0, rows 0)', 'session /ended']);
  const row = await h.db.prepare(`SELECT low_balance_refused_at AS refused FROM accounts WHERE id = 'acct_alice'`).first<{ refused: number | null }>();
  assert.ok(row?.refused, 'the refusal is recorded');
});
