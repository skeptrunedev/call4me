import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { Hono } from 'hono';
import { d1 } from './sqlite-d1';
import type { AppEnv } from '../src/server/lib/context';

const workerModule = `export class DurableObject {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: `data:text/javascript,${encodeURIComponent(workerModule)}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { authRoutes } = await import('../src/server/routes/auth');
const { mountAuth } = await import('../src/server/lib/auth');

// Nov 29, 2026: a Workspace user came back from Google 5m53s after "sign in with google" and got "State
// mismatch: State not persisted correctly". better-auth keeps the state in the database for 10 minutes
// but set the browser's copy to expire in 5, and every sign-in that week slower than that failed.
test('a Google sign-in keeps its state in the browser as long as the server does', async () => {
  const env = { DB: d1(), BETTER_AUTH_SECRET: 'test-secret-that-is-long-enough-for-better-auth', APP_NAME: 'call4me', GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret' } as unknown as Env;
  const app = new Hono<AppEnv>();
  mountAuth(app);
  app.route('/', authRoutes);
  const started = Date.now();
  const res = await app.request('https://call4.me/login/google', { method: 'POST', headers: { origin: 'https://call4.me', 'cf-connecting-ip': '203.0.113.9' }, body: new URLSearchParams({ next: '/account' }), redirect: 'manual' }, env);
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location') ?? '', /^https:\/\/accounts\.google\.com\//);

  const state = res.headers.getSetCookie().find((c) => /^[^=]*\.state=/.test(c));
  assert.ok(state, 'the state cookie is set');
  assert.equal(Number(/max-age=(\d+)/i.exec(state)?.[1]), 600);

  const row = await env.DB.prepare(`SELECT "expiresAt" AS expires_at FROM verification WHERE identifier LIKE '%' || ? || '%'`).bind(new URL(res.headers.get('location')!).searchParams.get('state')).first<{ expires_at: number | string }>();
  assert.ok(row, 'the state is stored');
  const expires = typeof row.expires_at === 'number' ? row.expires_at : Date.parse(row.expires_at);
  assert.ok(Math.abs(expires - started - 600_000) < 5_000, `the stored state lasts 10 minutes too (${expires - started}ms)`);
});
