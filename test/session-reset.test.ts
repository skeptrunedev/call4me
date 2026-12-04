// A staging test resets a call's session the way Cloudflare resets one that runs over its CPU limit
// (npm run staging:reset-test). Production has no SESSION_RESET_SECRET, so nothing reaches a session
// that way there.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      const module = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }';
      return { url: `data:text/javascript,${encodeURIComponent(module)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { default: worker } = await import('../src/server/voice/worker');

function env(secret?: string) {
  const reached: string[] = [];
  const stub = { fetch: async (req: Request) => (reached.push(new URL(req.url).pathname), Promise.reject(new Error('reset by a staging test'))) };
  return { reached, env: { STREAM_SECRET: 'stream', SESSION_RESET_SECRET: secret, VOICE_SESSION: { idFromName: (n: string) => n, get: () => stub } } as any };
}
const reset = async (e: any, token?: string) =>
  (await worker.fetch(new Request('https://voice.call4.me/voice/reset/call_abc', { method: 'POST', headers: token === undefined ? {} : { authorization: `Bearer ${token}` } }) as any, e, {} as any)) as Response;

test("a session can only be reset where there is a reset secret, and only with it", async () => {
  const prod = env();
  assert.equal((await reset(prod.env, '')).status, 404);
  assert.equal((await reset(prod.env)).status, 404);
  assert.deepEqual(prod.reached, []);
  const staging = env('s3cret');
  assert.equal((await reset(staging.env)).status, 403);
  assert.equal((await reset(staging.env, 'stream')).status, 403);
  assert.deepEqual(staging.reached, []);
  const res = await reset(staging.env, 's3cret');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'reset: Error: reset by a staging test');
  assert.deepEqual(staging.reached, ['/reset']);
});

test('a session told to reset where resets are not allowed carries on', async () => {
  const { VoiceSession } = await import('../src/server/voice/session');
  let aborted = false;
  const session = new VoiceSession({ storage: {}, abort: () => (aborted = true) } as any, {} as any);
  const res = await session.fetch(new Request('https://session/reset', { method: 'POST' }));
  assert.equal(res.status, 404);
  assert.equal(aborted, false);
});
