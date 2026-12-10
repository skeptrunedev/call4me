import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { Account } from '../src/server/services/accounts';
import { d1 } from './sqlite-d1';
import { executionCtx } from './edge-cache';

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
const { createCall4meServer } = await import('../src/server/mcp/server');

class Socket {
  static OPEN = 1;
  readyState = 1;
  sent: any[] = [];
  send(value: string) { this.sent.push(JSON.parse(value)); }
}
Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true });

/** A call's voice session: answered and mid-conversation unless told otherwise. */
function session(t: TestContext, { live = true, talking = true } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const s = new VoiceSession({ storage: {} } as any, {} as any) as any;
  s.setup = { callId: 'call_tell', person: { name: 'Alice' } };
  s.live = new Socket();
  s.liveReady = live;
  s.answered = talking;
  if (talking) s.transcript = [{ role: 'them', text: 'Rise Bakery, this is Sam.', at: 9_000 }, { role: 'caller', text: 'Hi, do you have sourdough left?', at: 9_500 }];
  return s;
}

const instruct = async (s: any, instruction: string) =>
  (await (await s.fetch(new Request('https://session/instruct', { method: 'POST', body: JSON.stringify({ instruction }) }))).json()) as { message: string };

test('an instruction mid-conversation joins the voice model\'s instructions at once, never its commentary, and the transcript notes it', async (t) => {
  const s = session(t);
  const { message } = await instruct(s, 'Ask whether they have Sunday too.');
  assert.match(message, /acts on it at its next turn/);
  assert.equal(s.live.sent.length, 1);
  const sent = s.live.sent[0];
  assert.equal(sent.type, 'session.instructions.append', 'commentary is what the caller says: it read an instruction to the business');
  assert.match(sent.content, /Alice told you mid-call: "Ask whether they have Sunday too\."/);
  assert.match(sent.content, /not words to repeat/);
  assert.deepEqual(s.transcript.at(-1), { role: 'note', text: 'Alice told the caller: Ask whether they have Sunday too.', at: 10_000 });
});

test('with the person on the line, an instruction waits in the caller\'s instructions until they hand the call back', async (t) => {
  const s = session(t);
  s.personOn = true;
  const { message } = await instruct(s, 'You can go up to $200.');
  assert.match(message, /once Alice hands the call back/);
  assert.equal(s.live.sent.at(-1).type, 'session.instructions.append');
  assert.match(s.live.sent.at(-1).content, /Alice is on the call now, so act on it once they hand the call back/);
});

test('an instruction before the caller has said a word joins its instructions, so it speaks into no ringing', async (t) => {
  const s = session(t, { talking: false });
  const { message } = await instruct(s, 'Ask for a table by the window.');
  assert.match(message, /from its first words on the call/);
  assert.equal(s.live.sent.length, 1);
  assert.equal(s.live.sent[0].type, 'session.instructions.append');
  assert.match(s.live.sent[0].content, /Alice told you mid-call: "Ask for a table by the window\."/);
});

test('an instruction that lands while the voice session starts is given to it once it has started', async (t) => {
  const s = session(t, { live: false, talking: false });
  s.queueMachineUpdate = async () => {};
  s.nudgeWhenSilent = () => {};
  s.sessionEndsAt = () => 200_000;
  s.ctx.storage.put = async () => {};
  await instruct(s, 'Ask for a table by the window.');
  assert.deepEqual(s.live.sent, [], 'no voice session can hear it yet');
  await s.onLive(JSON.stringify({ type: 'session.started', session: { id: 'live_1' } }));
  const told = s.live.sent.filter((m: any) => m.type === 'session.instructions.append');
  assert.equal(told.length, 1);
  assert.match(told[0].content, /Ask for a table by the window/);
  await instruct(s, 'Ask whether they have Sunday too.');
  assert.equal(s.live.sent.filter((m: any) => /Ask for a table/.test(m.content ?? '')).length, 1, 'each instruction is given once');
});

test('every instruction stands for a voice session that takes the call over', async (t) => {
  const s = session(t);
  await instruct(s, 'Ask whether they have Sunday too.');
  await instruct(s, 'You can go up to $200.');
  const resumed = s.callSoFar(s.transcript);
  const standing = resumed.at(-1).content[0].text as string;
  assert.match(standing, /Alice told you mid-call: "Ask whether they have Sunday too\."/);
  assert.match(standing, /Alice told you mid-call: "You can go up to \$200\."/);
});

test('an instruction to a call that has ended goes nowhere', async (t) => {
  const s = session(t);
  s.ended = true;
  assert.equal((await instruct(s, 'Ask about Sunday.')).message, 'the call has ended');
  assert.deepEqual(s.live.sent, []);
  assert.deepEqual(s.told, []);
});

/** The call4me MCP server for acct_alice, with a voice session stub that records what reaches it. */
async function mcp(status: string) {
  const db = d1();
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at) VALUES ('call_tell', 'acct_alice', '+14155550100', 'Test business', 'Book a table', '{}', ?, 0)`).bind(status).run();
  const reached: { url: string; body: unknown }[] = [];
  const VOICE_SESSION = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        reached.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json({ message: 'the caller has it and acts on it at its next turn to speak' });
      },
    }),
  };
  const account = { id: 'acct_alice', email: 'alice@example.com' } as Account;
  const handler = createMcpHandler(() => createCall4meServer({ ctx: executionCtx, env: { DB: db, VOICE_SESSION } as unknown as Env, origin: 'https://call4.me', account, stripe: () => { throw new Error('no stripe in tests'); } }), { legacy: 'stateless' });
  const rpc = async (method: string, params: Record<string, unknown>) => {
    const res = await handler.fetch(new Request('https://call4.me/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }));
    const text = await res.text();
    const json = text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: '))!.slice(6);
    return (JSON.parse(json) as { result: any }).result;
  };
  return { rpc, reached };
}

test('call4me_tell_caller hands the instruction to the call\'s voice session', async () => {
  const { rpc, reached } = await mcp('in_progress');
  const result = await rpc('tools/call', { name: 'call4me_tell_caller', arguments: { call_id: 'call_tell', instruction: '  Ask whether they have Sunday too. ' } });
  assert.equal(result.isError, undefined);
  assert.equal(result.content[0].text, 'the caller has it and acts on it at its next turn to speak: "Ask whether they have Sunday too."');
  assert.deepEqual(reached, [{ url: 'https://session/instruct', body: { instruction: 'Ask whether they have Sunday too.' } }]);
});

test('call4me_tell_caller refuses a call that has ended', async () => {
  const { rpc, reached } = await mcp('completed');
  const result = await rpc('tools/call', { name: 'call4me_tell_caller', arguments: { call_id: 'call_tell', instruction: 'Ask about Sunday.' } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /the call is not live/);
  assert.deepEqual(reached, []);
});
