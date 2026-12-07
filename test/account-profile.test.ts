import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';
import type { AppEnv } from '../src/server/lib/context';
import type { Account } from '../src/server/services/accounts';
import { profiles } from '../src/server/services/profiles';
import { pub } from '../src/server/routes/public';
import { d1 } from './sqlite-d1';
import { executionCtx, installEdgeCache } from './edge-cache';

installEdgeCache();

function setup(signedIn = true) {
  const sqlite = d1();
  const db = Object.assign(sqlite, { withSession: () => sqlite as unknown as D1DatabaseSession });
  const app = new Hono<AppEnv>();
  app.use('*', contextStorage());
  app.use('*', async (c, next) => {
    c.set('account', signedIn ? ({ id: 'acct_alice', email: 'alice@example.com' } as Account) : null);
    await next();
  });
  app.route('/', pub);
  const env = { DB: db, BETTER_AUTH_SECRET: 'test-secret', PRICE_PER_MINUTE_CENTS: '25' } as unknown as Env;
  const request = (path: string, method = 'GET', body?: string, origin: string | null = 'https://call4.me') =>
    app.request(`https://call4.me${path}`, { method, headers: { ...(origin === null ? {} : { origin }), 'content-type': 'application/x-www-form-urlencoded' }, ...(body === undefined ? {} : { body }) }, env, executionCtx);
  return { db, request };
}

const seed = (db: D1Database) => profiles(db).update('acct_alice', { full_name: 'Alice Example', date_of_birth: '1990-03-14', phone: '+1 202 555 0123' });

test('the account page shows the saved profile in editable fields, uncached', async () => {
  const { db, request } = setup();
  await seed(db);
  const res = await request('/account');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  const html = await res.text();
  assert.match(html, /<h2 id="profile">calling profile<\/h2>/);
  assert.match(html, /name="full_name" value="Alice Example"/);
  assert.match(html, /name="vin" value=""/);
  assert.match(html, /delete my whole calling profile/);
});

test('saving the form updates fields and deletes emptied ones', async () => {
  const { db, request } = setup();
  await seed(db);
  const res = await request('/account/profile', 'POST', 'full_name=Alice+B.+Example&date_of_birth=&phone=%2B1+202+555+0123&vin=');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/account#profile');
  assert.deepEqual(await profiles(db).get('acct_alice'), { full_name: 'Alice B. Example', phone: '+1 202 555 0123' });
});

test('an invalid value is refused with the reason and nothing changes', async () => {
  const { db, request } = setup();
  await seed(db);
  const res = await request('/account/profile', 'POST', 'full_name=Someone+Else&date_of_birth=sometime');
  assert.equal(res.status, 400);
  assert.match(await res.text(), /date of birth: write the full date/);
  assert.equal((await profiles(db).get('acct_alice')).full_name, 'Alice Example');
});

// Cesar filled in the whole form, saved, and got it back empty with an error about his date of birth;
// filled it in again and got it back empty about his phone number, and gave up (Dec 7).
test('a refused save keeps everything typed in the form and names every problem at once', async () => {
  const { db, request } = setup();
  await seed(db);
  const res = await request('/account/profile', 'POST', 'full_name=Cesar+Example&date_of_birth=sometime&phone=555-01&vin=1HGCM82633A004352&address=');
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /name="full_name" value="Cesar Example"/);
  assert.match(html, /name="date_of_birth" value="sometime"/);
  assert.match(html, /name="phone" value="555-01"/);
  assert.match(html, /name="vin" value="1HGCM82633A004352"/);
  assert.match(html, /name="address" value=""/);
  assert.match(html, /date of birth: write the full date/);
  assert.match(html, /phone number: [^<]*country code/);
  assert.deepEqual(await profiles(db).get('acct_alice'), { full_name: 'Alice Example', date_of_birth: '1990-03-14', phone: '+1 202 555 0123' });
});

test('a date of birth is taken in the orders and languages people write one', async () => {
  const { db } = setup();
  for (const date of ['14/03/1990', '14-03-1990', '14.03.1990', '03/14/1990', '1990-03-14', '1990/03/14', '3/4/1990', '3/4/90', '14 March 1990', 'March 14, 1990', 'Mar 14 1990', '14th of March, 1990', '14 de marzo de 1990', '14 mars 1990', '14. März 1990', '14 de março de 1990', 'March 9, 1990 (03/09/1990)']) {
    assert.equal((await profiles(db).update('acct_alice', { date_of_birth: date })).date_of_birth, date, date);
  }
  for (const date of ['sometime', '1990', '03/1990', '03/14', '31/02/1990', '14/14/1990', `01/01/${new Date().getUTCFullYear() + 1}`, '1890-01-01']) {
    await assert.rejects(profiles(db).update('acct_alice', { date_of_birth: date }), /date_of_birth: write the full date/, date);
  }
});

test('a phone number from any country is taken, written its local way or with its country code', async () => {
  const { db } = setup();
  for (const phone of ['612 345 678', '+34 612 345 678', '0034 612 345 678', '+52 55 1234 5678', '0712 345 678', '(415) 555-0123', '415.555.0123', '14155550123', '+1 202 555 0123']) {
    assert.equal((await profiles(db).update('acct_alice', { phone })).phone, phone, phone);
  }
  for (const phone of ['555-01', 'call my cell', '+1 202 555 0123 1234567890']) {
    await assert.rejects(profiles(db).update('acct_alice', { phone }), /phone: write just the number, with its country code/, phone);
  }
});

test('delete removes the whole profile', async () => {
  const { db, request } = setup();
  await seed(db);
  assert.equal((await request('/account/profile/clear', 'POST', '')).status, 303);
  assert.deepEqual(await profiles(db).get('acct_alice'), {});
});

test('profile forms refuse cross-site posts and signed-out visitors', async () => {
  const { db, request } = setup();
  await seed(db);
  for (const origin of [null, 'null', 'https://evil.example']) {
    assert.equal((await request('/account/profile', 'POST', 'full_name=', origin)).status, 403);
    assert.equal((await request('/account/profile/clear', 'POST', '', origin)).status, 403);
  }
  assert.equal((await profiles(db).get('acct_alice')).full_name, 'Alice Example');
  const out = setup(false);
  assert.equal((await out.request('/account/profile', 'POST', 'full_name=x')).headers.get('location'), '/login?next=/account');
});

test('before the first call the account page leads with connecting an app, chatgpt plugin included', async () => {
  const { request } = setup();
  const html = await (await request('/account')).text();
  assert.match(html, /<section class="box" id="first-call"/);
  assert.match(html, /href="https:\/\/chatgpt\.com\/plugins\/plugin_asdk_app_[^"]+">add the call4me plugin<\/a>/);
  assert.match(html, /use this account \(alice@example\.com\)/);
  assert.match(html, /<textarea id="agent-prompt" readonly="" rows="12" aria-label="prompt for your agent">Set up call4me/);
});
