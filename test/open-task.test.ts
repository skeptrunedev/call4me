import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { d1 } from './sqlite-d1';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      const module = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }';
      return { url: `data:text/javascript,${encodeURIComponent(module)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { VoiceSession } = await import('../src/server/voice/session');

class Socket extends EventTarget {
  static OPEN = 1;
  readyState = 1;
  sent: any[] = [];
  send(value: string) { this.sent.push(JSON.parse(value)); }
  close() { this.readyState = 3; }
}
Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true });

/**
 * An incoming call to Alice's line was told three open tasks in full; its back office can bring up
 * tasks 4 (Pine Vet) and 5 (Elm Street Electric). Bob's account has a task too.
 */
async function harness() {
  const db = d1();
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).run();
  const task = (id: string, account: string, business: string, facts: string, zdr = 0) =>
    run(
      `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, outcome, answered_at, created_at, zdr) VALUES (?, ?, 'outbound', '+14155550204', '+14155550111', ?, ?, ?, 'completed', 0, ?, 0, 0, ?)`,
      id,
      account,
      business,
      `get a quote from ${business} for the panel upgrade`,
      JSON.stringify({ on_behalf_of: 'Alice', facts, flexibility: 'any weekday morning', timezone: null, max_minutes: 30 }),
      JSON.stringify({ result: 'voicemail', summary: 'Left a voicemail asking for a quote.' }),
      zdr,
    );
  await task('call_pine', 'acct_alice', 'Pine Vet', 'Account 5512.');
  await task('call_elm', 'acct_alice', 'Elm Street Electric', 'The house is at 418 Elm Street; the account number is 77310428.');
  await task('call_bobs', 'acct_bob', 'Bob Roofing', 'Bob only.');
  await run(
    `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, created_at) VALUES ('call_in', 'acct_alice', 'inbound', '+14155550188', '+14155550111', 'incoming call', 'finish an unfinished task, or take a message', '{}', 'in_progress', 0, 0)`,
  );
  const values = new Map<string, unknown>();
  const storage = { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); } };
  const session = new VoiceSession({ storage, waitUntil() {} } as any, { DB: db } as any) as any;
  session.setup = {
    callId: 'call_in',
    instructions: 'Answer the phone.',
    backOffice: 'You are the back office.',
    voice: 'marin',
    maxSeconds: 1800,
    numbers: [],
    taskLookup: { first: 4, ids: ['call_pine', 'call_elm'] },
  };
  session.transcriptComplete = true;
  const live = new Socket();
  session.live = live;
  session.liveReady = true;
  const open = async (args: unknown) => {
    await session.runTool({ call_id: `f${live.sent.length}`, name: 'open_task', arguments: JSON.stringify(args) });
    return live.sent.filter((m) => m.type === 'response.item.create').at(-1).item.output as string;
  };
  return { db, run, session, live, values, open };
}

test("the back office brings up the task the caller is about: the line gets it in full, and a session taking over keeps it", async () => {
  // call_nmkemvpviz1uoza8: the line knew three of 114 open tasks, so a business calling back about
  // another was taken for a stranger. Now the line looks it up once the caller says who they are.
  const h = await harness();
  const output = await h.open({ task: 5 });
  assert.match(output, /task 5's details are with the assistant now/);
  const appended = h.live.sent.find((m) => m.type === 'session.instructions.append');
  assert.ok(appended, 'the line is told the task');
  assert.match(appended.content, /## Task 5: Elm Street Electric, for Alice/);
  assert.match(appended.content, /418 Elm Street/);
  assert.match(appended.content, /any weekday morning/);
  // Kept for any session that takes the call over, and its numbers checked as the caller reads them.
  const stored = h.values.get('setup') as { instructions: string; backOffice: string; numbers: string[]; taskLookup: { opened: string[] } };
  assert.match(stored.instructions, /## Task 5: Elm Street Electric/);
  assert.match(stored.backOffice, /Elm Street Electric/);
  assert.ok(stored.numbers.includes('77310428'));
  assert.deepEqual(stored.taskLookup.opened, ['call_elm']);

  // Asked again, nothing is told twice.
  assert.match(await h.open({ task: 5 }), /already with the assistant/);
  assert.equal(h.live.sent.filter((m) => m.type === 'session.instructions.append').length, 1);
});

test('a task number not on the list, or a task no longer there, brings up nothing and the line takes a message', async () => {
  const h = await harness();
  assert.match(await h.open({ task: 3 }), /no task 3 to bring up; take a message/);
  assert.match(await h.open({ task: 9 }), /no task 9 to bring up; take a message/);
  assert.match(await h.open({}), /there is no task to bring up; take a message/);
  // Another account's call is never brought up, whatever the list says.
  h.session.setup.taskLookup = { first: 4, ids: ['call_bobs'] };
  assert.match(await h.open({ task: 4 }), /task 4 is no longer available; take a message/);
  // A task whose content zero data retention deleted is gone too.
  h.session.setup.taskLookup = { first: 4, ids: ['call_pine'] };
  await h.run(`UPDATE calls SET purged_at = 1 WHERE id = 'call_pine'`);
  assert.match(await h.open({ task: 4 }), /task 4 is no longer available/);
  assert.equal(h.live.sent.filter((m) => m.type === 'session.instructions.append').length, 0);
});

test('the open_task tool is offered only to a call with tasks to look up', async () => {
  const h = await harness();
  const tools = (s: unknown) => h.session.sessionStart(s, []).session.delegation.responses.tools.map((t: { name: string }) => t.name);
  assert.ok(tools(h.session.setup).includes('open_task'));
  assert.ok(!tools({ ...h.session.setup, taskLookup: undefined }).includes('open_task'));
});

test('a line that says it will pull the task up and then takes a message instead is told to hand off for the look-up', async () => {
  // call_0zzcx7skrwoocqx2, Dec 14: "this is Mark from DAPS Medical, returning a missed call" was the
  // 21st of the line's 25 open tasks. The line said "One sec, let me pull that up." and went straight
  // on to ask for a callback number; the backstop for an unkept promise offered ask_user, end_call
  // and press_digits, none of them a look-up, so nothing was handed off and the task went unfinished.
  const h = await harness();
  const at = Date.now() - 10_000;
  h.session.transcript.push(
    { role: 'them', text: "Hi, this is Mark calling from Elm Street Electric. We got a missed call from this number and we're returning it.", at: at - 6_000 },
    { role: 'caller', text: 'One sec, let me pull that up.', at },
  );
  h.session.lastTranscriptAt = at;
  h.session.speechEndsAt = at + 2_000;
  h.session.checkMissedHandoff();
  const told = h.live.sent.find((m) => m.type === 'response.item.create')?.item?.content?.[0]?.text ?? '';
  assert.match(told, /never handed it off/, 'the unkept promise is caught');
  assert.match(told, /look up the task they're calling about/, 'and the look-up is one of the things to hand off for');

  // A call with no tasks to look up is told what it always was.
  const plain = await harness();
  plain.session.setup.taskLookup = undefined;
  plain.session.transcript.push(...h.session.transcript);
  plain.session.lastTranscriptAt = at;
  plain.session.speechEndsAt = at + 2_000;
  plain.session.checkMissedHandoff();
  const plainTold = plain.live.sent.find((m) => m.type === 'response.item.create')?.item?.content?.[0]?.text ?? '';
  assert.match(plainTold, /never handed it off/);
  assert.doesNotMatch(plainTold, /look up the task/);
});
