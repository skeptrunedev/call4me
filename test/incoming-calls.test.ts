import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';
import type { AppEnv } from '../src/server/lib/context';
import { accounts } from '../src/server/services/accounts';
import { balanceView } from '../src/server/services/call-ops';
import { pub } from '../src/server/routes/public';
import { d1 } from './sqlite-d1';
import { executionCtx, installEdgeCache } from './edge-cache';

installEdgeCache();

/** The account pages, signed in as Alice, whose account is read fresh on every request as sign-in does. */
function setup() {
  const sqlite = d1();
  const db = Object.assign(sqlite, { withSession: () => sqlite as unknown as D1DatabaseSession });
  const app = new Hono<AppEnv>();
  app.use('*', contextStorage());
  app.use('*', async (c, next) => {
    c.set('account', await accounts(db).byId('acct_alice'));
    await next();
  });
  app.route('/', pub);
  const env = { DB: db, BETTER_AUTH_SECRET: 'test-secret', PRICE_PER_MINUTE_CENTS: '25' } as unknown as Env;
  const request = (path: string, method = 'GET', body?: string, origin = 'https://call4.me') =>
    app.request(`https://call4.me${path}`, { method, headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, ...(body === undefined ? {} : { body }) }, env, executionCtx);
  const answering = async () => (await db.prepare(`SELECT answer_calls FROM accounts WHERE id = 'acct_alice'`).first<{ answer_calls: number }>())!.answer_calls;
  return { db, env, request, answering };
}

test('the incoming calls switch refuses a post from another site', async () => {
  const { request, answering } = setup();
  const res = await request('/account/answering', 'POST', 'on=0', 'https://evil.example');
  assert.equal(res.status, 403);
  assert.equal(await answering(), 1);
});
