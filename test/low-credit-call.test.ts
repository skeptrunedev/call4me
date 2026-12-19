import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { beforeEach } from 'node:test';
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
const { createCall4meServer } = await import('../src/server/mcp/server');
const { followCall } = await import('../src/server/services/call-ops');

/**
 * Dec 17, 2026: a ChatGPT user's call ran out of credit 25 seconds after our caller asked them a
 * question, with the business waiting on the line. They added $10 two minutes later. Their agent
 * polled the call the whole time and saw nothing coming: 92 calls in 30 days ran out like that.
 * A call a few minutes from running out says so where the agent looks, so the user can add credits.
 */
const MIN = 60_000;
let db: D1Database;
let env: Env;

const ledger = (cents: number, ref: string) =>
  db.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES (?, 'acct_alice', ?, 'topup', ?, 'test', 0)`).bind(ref, cents, ref).run();
/** A call answered `ago` ms ago, holding `holdCents` for its length at 25 cents a minute. */
const live = (id: string, ago: number, holdCents: number, status = 'in_progress') =>
  db
    .prepare(
      `INSERT INTO calls (id, account_id, direction, to_number, from_number, business, goal, brief, status, hold_cents, answered_at, created_at) VALUES (?, 'acct_alice', 'outbound', '+14155550100', '+14155550199', 'Northside Clinic', 'book a visit', '{}', ?, ?, ?, ?)`,
    )
    .bind(id, status, holdCents, Date.now() - ago, Date.now() - ago - 10_000)
    .run();

const getCall = async (callId: string, surface: 'agents' | 'chatgpt' = 'agents') => {
  const account = (await db.prepare(`SELECT * FROM accounts WHERE id = 'acct_alice'`).first()) as Account;
  const handler = createMcpHandler(() => createCall4meServer({ ctx: executionCtx, env, surface, origin: 'https://call4.me', account, stripe: () => { throw new Error('no stripe'); } }), { legacy: 'stateless' });
  const res = await handler.fetch(new Request('https://call4.me/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'call4me_get_call', arguments: { call_id: callId } } }) }));
  const text = await res.text();
  const json = text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: '))!.slice(6);
  return (JSON.parse(json) as { result: { content: { text: string }[]; structuredContent: { credit_minutes_left: number | null } } }).result;
};

beforeEach(() => {
  db = d1();
  env = { DB: db, PRICE_PER_MINUTE_CENTS: '25' } as unknown as Env;
});

test('a live call a few minutes from running out of credit tells the agent to have the user add credits', async () => {
  // Ten minutes held ($2.50), six used: four left on the call, and 12 cents in the account.
  await live('call_low', 6 * MIN - 5_000, 250);
  await ledger(12, 'test:left');
  const { call } = await followCall(env, 'acct_alice', 'call_low', 0);
  assert.equal(call!.credit_minutes_left, 4);
  const agents = await getCall('call_low');
  assert.equal(agents.structuredContent.credit_minutes_left, 4);
  assert.match(agents.content[0].text, /LOW CREDITS: credits pay for about 4 more minutes of this call/);
  assert.match(agents.content[0].text, /call4me_add_funds/);
  // ChatGPT's server has no add_funds tool: the user adds them on the website.
  const chatgpt = await getCall('call_low', 'chatgpt');
  assert.match(chatgpt.content[0].text, /LOW CREDITS/);
  assert.doesNotMatch(chatgpt.content[0].text, /call4me_add_funds/);
  assert.match(chatgpt.content[0].text, /call4me website/);
});

test('credits added take the warning away', async () => {
  await live('call_low', 6 * MIN - 5_000, 250);
  await ledger(1000, 'test:topup');
  const { call } = await followCall(env, 'acct_alice', 'call_low', 0);
  assert.equal(call!.credit_minutes_left, null);
  assert.doesNotMatch((await getCall('call_low')).content[0].text, /LOW CREDITS/);
});

test('a call with credits for well past its own length, one not answered yet, and one over get no warning', async () => {
  // Twenty minutes held and two used, with nothing else in the account: plenty.
  await live('call_long', 2 * MIN, 500);
  assert.equal((await followCall(env, 'acct_alice', 'call_long', 0)).call!.credit_minutes_left, null);
  await db.prepare(`INSERT INTO calls (id, account_id, direction, to_number, business, goal, brief, status, hold_cents, created_at) VALUES ('call_ringing', 'acct_alice', 'outbound', '+14155550100', 'Northside Clinic', 'book a visit', '{}', 'dialing', 50, ?)`).bind(Date.now()).run();
  assert.equal((await followCall(env, 'acct_alice', 'call_ringing', 0)).call!.credit_minutes_left, null);
  await live('call_done', 9 * MIN, 250, 'completed');
  assert.equal((await followCall(env, 'acct_alice', 'call_done', 0)).call!.credit_minutes_left, null);
});

test('a call down to its last minute of credit says it ends within a minute', async () => {
  await live('call_last', 9 * MIN + 20_000, 250);
  const { call } = await followCall(env, 'acct_alice', 'call_last', 0);
  assert.equal(call!.credit_minutes_left, 0);
  assert.match((await getCall('call_last')).content[0].text, /LOW CREDITS: credits pay for less than a minute more of this call/);
});

test("another live call that reaches its time limit first counts against this one's credits", async () => {
  // Ten minutes held, six used, $1.50 in the account: alone, ten minutes left. The other call,
  // talking with a minute to its limit, takes its next two minutes of the $1.50 first.
  const limits = (id: string, limitIn: number) => db.prepare(`UPDATE calls SET limit_at = ?, price_cents = 25 WHERE id = ?`).bind(Date.now() + limitIn, id).run();
  await live('call_low', 6 * MIN - 5_000, 250);
  await limits('call_low', 4 * MIN);
  await ledger(150, 'test:left');
  assert.equal((await followCall(env, 'acct_alice', 'call_low', 0)).call!.credit_minutes_left, null, 'alone, more than five minutes');
  await live('call_other', 9 * MIN, 250);
  await limits('call_other', 1 * MIN);
  assert.ok((await followCall(env, 'acct_alice', 'call_low', 0)).call!.credit_minutes_left! <= 5);
});
