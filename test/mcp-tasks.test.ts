import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, createMcpHandler, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { hasTaskServerCapabilityV2, isCreateTaskResultV2, isDetailedTaskV2, withTaskCapabilityV2 } from '@modelcontextprotocol/ext-tasks/core/v2';
import { accounts, type Account } from '../src/server/services/accounts';
import { calls } from '../src/server/services/calls';
import { d1 } from './sqlite-d1';
import { executionCtx } from './edge-cache';

// The server imports the voice session, whose base class only exists on Workers.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      const module = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }';
      return { url: `data:text/javascript,${encodeURIComponent(module)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { createCall4meServer } = await import('../src/server/mcp/server');

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const PLACE = { to: '+1 415 555 0123', business: 'Rosa', category: 'general', goal: 'Book a table for two at 7', details: { questions: 'Do you have a table for two at 7 tonight?' } };

type Message = { result?: any; error?: { code: number; message: string } };

/** An empty acknowledgement, which tasks/update and tasks/cancel answer with (the server stamps its identity in _meta). */
const acked = (m: Message) => assert.deepEqual({ ...m.result, _meta: undefined }, { resultType: 'complete', _meta: undefined }, JSON.stringify(m));

/**
 * Alice's call4me MCP server on protocol revision 2026-07-28, as Claude Code speaks it: no
 * session, every request carrying its client capabilities. The carrier and the voice session are
 * stubs that record what reaches them.
 */
async function harness(t: TestContext) {
  const db = d1();
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).run();
  await run(`UPDATE accounts SET display_name = 'Alice' WHERE id = 'acct_alice'`);
  await run(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES ('l1', 'acct_alice', 10000, 'topup', 'test:topup', 'card', 0)`);
  await run(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at) VALUES ('n1', 'acct_alice', '+14155550111', 'US', 'local', 1, 0, NULL, 'active', 0)`);
  const realFetch = globalThis.fetch;
  let dialed = 0;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    if (init?.method === 'POST' && new URL(String(input)).pathname === '/v2/calls') return json(200, { data: { call_control_id: `v3:rosa-${++dialed}` } });
    return json(200, { data: {} });
  }) as typeof fetch;
  t.after(() => (globalThis.fetch = realFetch));
  const session: { path: string; body: unknown }[] = [];
  const env = {
    DB: db,
    PRICE_PER_MINUTE_CENTS: '25',
    TELNYX_API_KEY: 'test',
    TELNYX_CONNECTION_ID: 'conn',
    STREAM_SECRET: 'secret',
    VOICE_HOST: 'voice.example',
    VOICE_SESSION: {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async (url: string, init?: RequestInit) => {
          session.push({ path: new URL(url).pathname, body: init?.body ? JSON.parse(String(init.body)) : null });
          return Response.json({ message: 'done' });
        },
      }),
    },
  } as unknown as Env;

  const as = async (accountId: string) => {
    const account = (await accounts(db).byId(accountId)) as Account;
    return createMcpHandler(() => createCall4meServer({ ctx: executionCtx, env, origin: 'https://call4.me', account, stripe: () => { throw new Error('no stripe in tests'); } }), { legacy: 'stateless' });
  };
  const handlers = { alice: await as('acct_alice'), bob: await as('acct_bob') };

  /** One request, with the tasks extension among its client capabilities unless told otherwise. */
  const rpc = async (method: string, params: Record<string, unknown>, { tasks = true, who = 'alice' as keyof typeof handlers } = {}): Promise<Message> => {
    const envelope = { _meta: { [PROTOCOL_VERSION_META_KEY]: '2026-07-28', [CLIENT_INFO_META_KEY]: { name: 'test-client', version: '1.0.0' }, [CLIENT_CAPABILITIES_META_KEY]: {} } };
    const meta = tasks ? withTaskCapabilityV2(envelope as any) : envelope;
    const name = (params.name ?? params.taskId) as string | undefined;
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) };
    const res = await handlers[who].fetch(new Request('https://call4.me/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, ...meta } }) }));
    const text = await res.text();
    return JSON.parse(text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: '))!.slice(6)) as Message;
  };
  const place = () => rpc('tools/call', { name: 'call4me_place_call', arguments: PLACE });
  return { db, rpc, place, session };
}

test('server/discover advertises the tasks extension', async (t) => {
  const { rpc } = await harness(t);
  const { result } = await rpc('server/discover', {});
  assert.ok(hasTaskServerCapabilityV2(result.capabilities), JSON.stringify(result.capabilities));
});

test('a placed call is a task named by its call id for a client that runs tasks, and the plain result for one that does not', async (t) => {
  const { db, rpc, place } = await harness(t);
  const { result: created } = await place();
  assert.ok(isCreateTaskResultV2(created), JSON.stringify(created));
  assert.equal(created.status, 'working');
  assert.match(created.taskId, /^call_[a-z0-9]{16}$/);
  assert.equal(created.ttlMs, null, 'a call row is kept, so its task never expires');
  assert.equal(created.pollIntervalMs, 3_000);
  assert.match(created.statusMessage, /Your call4me number is \(415\) 555-0111/);
  assert.equal((await calls(db).forAccount('acct_alice', created.taskId)).status, 'dialing', 'durably created before the answer');

  const { result: plain } = await rpc('tools/call', { name: 'call4me_place_call', arguments: PLACE }, { tasks: false });
  assert.equal(plain.resultType, 'complete');
  assert.match(plain.content[0].text, /Poll call4me_get_call/);
});

test('a refused call is no task: the client gets the refusal to act on', async (t) => {
  const { rpc } = await harness(t);
  const { result } = await rpc('tools/call', { name: 'call4me_place_call', arguments: { ...PLACE, details: {} } });
  assert.equal(result.resultType, 'complete');
  assert.equal(result.isError, true);
});

test("tasks/get follows the call: working, the caller's question as a form for the user, then working again once it is answered", async (t) => {
  const { db, rpc, place, session } = await harness(t);
  const { taskId } = (await place()).result;
  const working = (await rpc('tasks/get', { taskId })).result;
  assert.ok(isDetailedTaskV2(working), JSON.stringify(working));
  assert.equal(working.resultType, 'complete');
  assert.equal(working.status, 'working');
  assert.equal(working.statusMessage, 'ringing Rosa at (415) 555-0123');

  await db.prepare(`UPDATE calls SET status = 'in_progress', answered_at = ? WHERE id = ?`).bind(Date.now(), taskId).run();
  const qid = await calls(db).ask(taskId, 'What name is the reservation under?');
  const asking = (await rpc('tasks/get', { taskId })).result;
  assert.ok(isDetailedTaskV2(asking), JSON.stringify(asking));
  assert.equal(asking.status, 'input_required');
  assert.deepEqual(Object.keys(asking.inputRequests), [qid], 'keyed by question id, which is never reused');
  const form = asking.inputRequests[qid];
  assert.equal(form.method, 'elicitation/create');
  assert.equal(form.params.mode, 'form');
  assert.equal(form.params.message, 'Rosa is waiting on the line. The caller asks: What name is the reservation under?');
  assert.deepEqual(form.params.requestedSchema.required, ['answer']);
  assert.equal(form.params.requestedSchema.properties.answer.type, 'string');

  acked(await rpc('tasks/update', { taskId, inputResponses: { [qid]: { action: 'decline' } } }));
  assert.equal((await calls(db).questions(taskId))[0].answer, null, 'a declined form answers nothing');

  acked(await rpc('tasks/update', { taskId, inputResponses: { [qid]: { action: 'accept', content: { answer: ' Khami ' } }, q_never_asked: { action: 'accept', content: { answer: 'x' } } } }));
  assert.equal((await calls(db).questions(taskId))[0].answer, 'Khami');
  assert.deepEqual(session.at(-1), { path: '/answer', body: { id: qid, question: 'What name is the reservation under?', answer: 'Khami' } });
  assert.equal((await rpc('tasks/get', { taskId })).result.status, 'working');
  assert.equal((await rpc('tasks/get', { taskId })).result.statusMessage, 'on the call with Rosa');

  acked(await rpc('tasks/update', { taskId, inputResponses: { [qid]: { action: 'accept', content: { answer: 'Smith' } } } }));
  assert.equal((await calls(db).questions(taskId))[0].answer, 'Khami', 'an answered key is ignored');
});

test("a finished call's task is completed with call4me_get_call's result", async (t) => {
  const { db, rpc, place } = await harness(t);
  const { taskId } = (await place()).result;
  const qid = await calls(db).ask(taskId, 'What name is the reservation under?');
  await db.prepare(`UPDATE call_questions SET answer = 'Khami', answered_at = ? WHERE id = ?`).bind(Date.now(), qid).run();
  const outcome = { result: 'done', summary: 'Booked a table for two at 7 under Khami.', details: {} };
  await db.prepare(`UPDATE calls SET status = 'completed', answered_at = ?, ended_at = ?, outcome = ? WHERE id = ?`).bind(Date.now() - 60_000, Date.now(), JSON.stringify(outcome), taskId).run();
  const done = (await rpc('tasks/get', { taskId })).result;
  assert.ok(isDetailedTaskV2(done), JSON.stringify(done));
  assert.equal(done.status, 'completed');
  assert.equal(done.statusMessage, 'Booked a table for two at 7 under Khami.');
  assert.equal(done.result.isError, undefined);
  assert.match(done.result.content[0].text, /outcome: done\nBooked a table for two at 7 under Khami\./);
  assert.match(done.result.content[0].text, /questions the caller asked, and the answers it got:\n- What name is the reservation under\? → Khami/, 'the agent never saw the form the user answered');
  assert.equal(done.result.structuredContent.id, taskId);
  assert.equal(done.result.structuredContent.finished, true);
});

test('tasks/cancel hangs up a live call and only acknowledges one that has ended', async (t) => {
  const { db, rpc, place, session } = await harness(t);
  const { taskId } = (await place()).result;
  acked(await rpc('tasks/cancel', { taskId }));
  assert.equal(session.at(-1)!.path, '/hang-up');
  await db.prepare(`UPDATE calls SET status = 'completed', ended_at = ? WHERE id = ?`).bind(Date.now(), taskId).run();
  const before = session.length;
  acked(await rpc('tasks/cancel', { taskId }));
  assert.equal(session.length, before);
});

test("another account's call, or no call at all, is an unknown task; a client without the extension is told it needs it", async (t) => {
  const { rpc, place } = await harness(t);
  const { taskId } = (await place()).result;
  for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel']) {
    const params = method === 'tasks/update' ? { inputResponses: {} } : {};
    assert.equal((await rpc(method, { taskId, ...params }, { who: 'bob' })).error?.code, -32602, `${method} by another account`);
    assert.equal((await rpc(method, { taskId: 'call_nosuchcall0000', ...params })).error?.code, -32602, `${method} of no call`);
    const refused = await rpc(method, { taskId, ...params }, { tasks: false });
    assert.equal(refused.error?.code, -32021, `${method} without the extension`);
  }
});
