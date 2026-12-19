import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { Account } from '../src/server/services/accounts';
import { executionCtx } from './edge-cache';

// The server imports the voice session, whose base class only exists on Workers.
const workerModule = `export class DurableObject {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: `data:text/javascript,${encodeURIComponent(workerModule)}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { createCall4meServer, withCurrentToolNames } = await import('../src/server/mcp/server');

// Neither tools/list nor call4me_get_requirements without a category touches the database.
const account = { id: 'acct_test', email: 'test@example.com' } as Account;
const handler = createMcpHandler(() => createCall4meServer({ ctx: executionCtx, env: {} as Env, origin: 'https://call4.me', account, stripe: () => { throw new Error('no stripe in tests'); } }), { legacy: 'stateless' });

async function rpc(method: string, params: Record<string, unknown> = {}): Promise<{ result?: Record<string, unknown>; error?: { message: string } }> {
  const req = new Request('https://call4.me/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const res = await handler.fetch(await withCurrentToolNames(req));
  const text = await res.text();
  // Streamable HTTP may answer as SSE: the JSON-RPC message is the data line.
  const json = text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: '))!.slice(6);
  return JSON.parse(json) as { result?: Record<string, unknown>; error?: { message: string } };
}

test('tools/list shows only call4me_ tools', async () => {
  const { result } = await rpc('tools/list');
  const names = (result!.tools as { name: string }[]).map((t) => t.name);
  assert.ok(names.includes('call4me_place_call') && names.includes('call4me_hang_up') && names.includes('call4me_steer_call'));
  assert.deepEqual(names.filter((n) => !n.startsWith('call4me_')), []);
});

test('a saved callbay_ tool name still works', async () => {
  const { result, error } = await rpc('tools/call', { name: 'callbay_get_requirements', arguments: {} });
  assert.equal(error, undefined);
  assert.notEqual(result!.isError, true);
  assert.match(JSON.stringify(result!.content), /restaurant/i);
});

test('requests that are not a tools/call pass through untouched', async () => {
  const req = new Request('https://call4.me/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(await withCurrentToolNames(req), req);
});

test('each tool call logs its tool, account and outcome, never its arguments', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  await rpc('tools/call', { name: 'call4me_get_requirements', arguments: {} });
  // No database in this test, so looking a call up fails: an error result, logged as one.
  const original = console.error;
  console.error = () => {};
  try {
    await rpc('tools/call', { name: 'call4me_list_calls', arguments: { limit: 3 } });
  } finally {
    console.error = original;
  }
  const ok = lines.find((l) => l.startsWith('mcp tool call4me_get_requirements'));
  const failed = lines.find((l) => l.startsWith('mcp tool call4me_list_calls'));
  assert.match(ok!, /account=acct_test surface=agents \d+ms ok$/);
  assert.match(failed!, /account=acct_test surface=agents \d+ms error: something broke/);
  assert.ok(!failed!.includes('limit'), 'arguments are never logged');
});
