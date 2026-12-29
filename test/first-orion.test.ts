import assert from 'node:assert/strict';
import test from 'node:test';
import { syncFirstOrionNumbers } from '../src/server/services/first-orion';
import { d1 } from './sqlite-d1';

const realFetch = globalThis.fetch;
test.after(() => {
  globalThis.fetch = realFetch;
});

const addNumber = (db: D1Database, id: string, phone: string, status = 'active', country = 'US') =>
  db
    .prepare(
      `INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, paid_through, status, created_at)
       VALUES (?, 'acct_alice', ?, ?, 'local', 0, 0, NULL, ?, 0)`,
    )
    .bind(id, phone, country, status)
    .run();

test('sync adds missing active numbers, keeps extras, deletes stale numbers and paginates', async () => {
  const db = d1();
  await addNumber(db, 'n1', '+12025550142');
  await addNumber(db, 'n2', '+12025550143');
  await addNumber(db, 'n3', '+12025550144', 'released');
  await addNumber(db, 'n4', '+12025550145', 'active', 'CA');

  const calls: { method: string; url: string; auth?: string; body?: unknown }[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: url.toString(), auth: new Headers(init?.headers).get('authorization') ?? undefined, body });
    if (url.pathname === '/v1/auth') {
      assert.equal(method, 'POST');
      assert.equal(new Headers(init?.headers).get('x-api-key'), 'key');
      assert.equal(new Headers(init?.headers).get('x-secret-key'), 'secret');
      assert.equal(new Headers(init?.headers).get('x-service'), 'auth');
      return Response.json({ token: 'tok', token_type: 'Bearer', expires_in: 3600 });
    }
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer tok');
    if (url.pathname.endsWith('/phone-numbers') && method === 'GET') {
      if (!url.searchParams.get('pageHash')) {
        return Response.json({
          body: [{ phoneNumber: '+12025550142', status: 'APPROVED' }, { phoneNumber: '+12025550100', status: 'APPROVED' }],
          info: { count: 1, limit: 1024, nextPage: 'p2' },
        });
      }
      assert.equal(url.searchParams.get('pageHash'), 'p2');
      return Response.json({ body: [{ phoneNumber: '+17379832612', status: 'APPROVED' }], info: { count: 1, limit: 1024, nextPage: '' } });
    }
    if (url.pathname.endsWith('/phone-numbers/DELETE')) {
      assert.equal(method, 'POST');
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/phone-numbers') && method === 'POST') {
      return Response.json({ body: { phoneNumbers: [{ phoneNumber: '+12025550143', status: 'PENDING' }], rejectedPhoneNumbers: [] }, error: null }, { status: 201 });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  }) as typeof fetch;

  const result = await syncFirstOrionNumbers({
    db,
    apiKey: 'key',
    secretKey: 'secret',
    businessId: 'biz',
    extraNumbers: '+17379832612',
  });
  assert.deepEqual(result, { added: 1, removed: 1, rejected: 0 });
  const deletes = calls.filter((c) => c.url.endsWith('/phone-numbers/DELETE'));
  assert.deepEqual(deletes[0].body, { phoneNumbers: ['+12025550100'] });
  const creates = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/phone-numbers'));
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].body, [{ phoneNumber: '+12025550143', callPurposeCode: 'OB' }]);
});

test('sync counts rejected numbers from First Orion', async () => {
  const db = d1();
  await addNumber(db, 'n1', '+12025550142');
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/v1/auth') return Response.json({ token: 'tok' });
    if (url.pathname.endsWith('/phone-numbers') && (init?.method ?? 'GET') === 'GET') return Response.json({ body: [], info: { nextPage: '' } });
    return Response.json(
      { body: { phoneNumbers: [], rejectedPhoneNumbers: [{ phoneNumber: '+12025550142', rejectionReason: 'ALLOCATED_NUMBER_BUSINESS' }] }, error: null },
      { status: 201 },
    );
  }) as typeof fetch;
  assert.deepEqual(await syncFirstOrionNumbers({ db, apiKey: 'key', secretKey: 'secret', businessId: 'biz' }), { added: 0, removed: 0, rejected: 1 });
});

test('unset credentials skip and an empty desired set never deletes the registration', async () => {
  const db = d1();
  let fetched = false;
  globalThis.fetch = (async () => {
    fetched = true;
    throw new Error('should not fetch');
  }) as typeof fetch;
  assert.deepEqual(await syncFirstOrionNumbers({ db }), { added: 0, removed: 0, rejected: 0, skipped: true });
  assert.deepEqual(await syncFirstOrionNumbers({ db, apiKey: 'key', secretKey: 'secret', businessId: 'biz' }), { added: 0, removed: 0, rejected: 0, skipped: true });
  assert.equal(fetched, false);
});
