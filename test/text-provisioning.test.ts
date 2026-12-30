import assert from 'node:assert/strict';
import test from 'node:test';
import { CampaignPendingError, ensureCampaignAssignment, provisionTextNumber } from '../src/server/services/text-provisioning';
import { d1 } from './sqlite-d1';

const number = '+14155550111';
const campaign = 'campaign-1';

function fakeTelnyx(opts: { pending?: boolean } = {}) {
  const state = { pending: opts.pending ?? false };
  const profiles = new Map<string, Record<string, unknown>>();
  const numbers = new Map<string, { phone_number: string; messaging_profile_id: string; features: { sms: { domestic_two_way: boolean } }; test_mode: boolean }>();
  const replies = new Map<string, { op: string; country_code: string }[]>();
  const assignments = new Map<string, { phoneNumber: string; campaignId: string; assignmentStatus: string }>();
  let nextProfile = 1;
  const calls: string[] = [];
  const fetchApi: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${path}`);
    if (method === 'GET' && path.startsWith('/v2/phone_numbers/') && path.endsWith('/messaging')) {
      const phone = decodeURIComponent(path.slice('/v2/phone_numbers/'.length, -'/messaging'.length));
      return Response.json({ data: numbers.get(phone) ?? { phone_number: phone, messaging_profile_id: '', features: { sms: { domestic_two_way: true } }, test_mode: false } });
    }
    if (method === 'POST' && path === '/v2/messaging_profiles') {
      const id = `profile-${nextProfile++}`;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      profiles.set(id, { id, created_at: new Date(nextProfile).toISOString(), ...body });
      return Response.json({ data: profiles.get(id) });
    }
    if (method === 'GET' && path === '/v2/messaging_profiles') {
      const name = url.searchParams.get('filter[name]');
      return Response.json({ data: [...profiles.values()].filter((p) => !name || p.name === name) });
    }
    if (method === 'DELETE' && /^\/v2\/messaging_profiles\/[^/]+$/.test(path)) {
      profiles.delete(decodeURIComponent(path.split('/').pop()!));
      return Response.json({ data: {} });
    }
    if (method === 'GET' && /^\/v2\/messaging_profiles\/[^/]+$/.test(path)) {
      const id = decodeURIComponent(path.split('/').pop()!);
      return Response.json({ data: profiles.get(id) });
    }
    if (method === 'GET' && path.endsWith('/phone_numbers')) {
      const id = decodeURIComponent(path.split('/').slice(-2)[0]);
      const list = [...numbers.values()].filter((n) => n.messaging_profile_id === id);
      return Response.json({ data: list });
    }
    if (method === 'PATCH' && path.endsWith('/messaging')) {
      const phone = decodeURIComponent(path.slice('/v2/phone_numbers/'.length, -'/messaging'.length));
      const id = String((JSON.parse(String(init?.body)) as { messaging_profile_id: string }).messaging_profile_id);
      const line = { phone_number: phone, messaging_profile_id: id, features: { sms: { domestic_two_way: true } }, test_mode: false };
      numbers.set(phone, line);
      return Response.json({ data: line });
    }
    if (path.endsWith('/autoresp_configs')) {
      const id = decodeURIComponent(path.split('/').slice(-2)[0]);
      if (method === 'GET') return Response.json({ data: replies.get(id) ?? [] });
      const rule = JSON.parse(String(init?.body)) as { op: string; country_code: string };
      replies.set(id, [...(replies.get(id) ?? []), rule]);
      return Response.json({ data: { id: `${id}-${rule.op}`, ...rule } });
    }
    if (path === '/v2/10dlc/phone_number_campaigns') {
      if (method === 'GET') {
        const phone = url.searchParams.get('filter[phoneNumber]');
        const record = phone ? assignments.get(phone) : undefined;
        return Response.json({ records: record ? [record] : [], totalRecords: record ? 1 : 0 });
      }
      if (state.pending) {
        return Response.json({ errors: [{ code: '10036', title: 'Bad Request', detail: 'Campaign is still pending and has not been approved yet' }] }, { status: 400 });
      }
      const body = JSON.parse(String(init?.body)) as { phoneNumber: string; campaignId: string };
      const record = { phoneNumber: body.phoneNumber, campaignId: body.campaignId, assignmentStatus: 'PENDING_ASSIGNMENT' };
      assignments.set(body.phoneNumber, record);
      return Response.json({ data: record });
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { fetchApi, profiles, replies, assignments, calls, state };
}

test('provisioning creates one dedicated profile, STOP/START replies, campaign assignment and a sending inbox', async (t) => {
  const db = d1();
  await db.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, status, created_at)
    VALUES ('n1', 'acct_alice', ?, 'US', 'local', 1, 0, 'active', 0)`).bind(number).run();
  await db.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, created_at)
    VALUES ('paid', 'acct_alice', 1000, 'topup', 'stripe:test', 0)`).run();
  const fake = fakeTelnyx();
  t.mock.method(globalThis, 'fetch', fake.fetchApi);
  const env = { DB: db, TELNYX_API_KEY: 'key', CANONICAL_HOST: 'call4.me', TEXT_CAMPAIGN_ID: campaign } as unknown as Env;
  const first = await provisionTextNumber(env, { id: 'n1', phone_number: number });
  assert.equal(first.sending, true);
  assert.equal(first.campaignStatus, 'PENDING_ASSIGNMENT');
  assert.equal(fake.profiles.size, 1);
  assert.deepEqual([...(fake.replies.values())][0].map((r) => r.op).sort(), ['start', 'stop']);
  const inbox = await db.prepare('SELECT * FROM sms_inboxes WHERE number_id = ?').bind('n1').first<{ sending: number; profile_id: string }>();
  assert.equal(inbox?.sending, 1);
  assert.equal(inbox?.profile_id, first.profileId);
  const callsBefore = fake.calls.length;
  const second = await provisionTextNumber(env, { id: 'n1', phone_number: number });
  assert.equal(second.profileId, first.profileId);
  assert.equal(fake.profiles.size, 1);
  assert.equal([...fake.replies.values()].flat().length, 2);
  assert.ok(fake.calls.length > callsBefore);
  assert.equal((await db.prepare('SELECT sending FROM sms_inboxes WHERE number_id = ?').bind('n1').first<{ sending: number }>())?.sending, 1);
});

test('provisioning keeps an inbox receive-only while the campaign is pending, then enables sending', async (t) => {
  const db = d1();
  await db.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, status, created_at)
    VALUES ('n1', 'acct_alice', ?, 'US', 'local', 1, 0, 'active', 0)`).bind(number).run();
  await db.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, created_at)
    VALUES ('paid', 'acct_alice', 1000, 'topup', 'stripe:test', 0)`).run();
  const fake = fakeTelnyx({ pending: true });
  t.mock.method(globalThis, 'fetch', fake.fetchApi);
  const env = { DB: db, TELNYX_API_KEY: 'key', CANONICAL_HOST: 'call4.me', TEXT_CAMPAIGN_ID: campaign } as unknown as Env;
  const first = await provisionTextNumber(env, { id: 'n1', phone_number: number });
  assert.equal(first.sending, false);
  assert.equal(first.campaignStatus, 'campaign pending');
  assert.equal((await db.prepare('SELECT sending FROM sms_inboxes WHERE number_id = ?').bind('n1').first<{ sending: number }>())?.sending, 0);
  await assert.rejects(ensureCampaignAssignment(env, number, campaign), CampaignPendingError);
  fake.state.pending = false;
  const second = await provisionTextNumber(env, { id: 'n1', phone_number: number });
  assert.equal(second.sending, true);
  assert.equal(fake.profiles.size, 1);
  assert.equal((await db.prepare('SELECT sending FROM sms_inboxes WHERE number_id = ?').bind('n1').first<{ sending: number }>())?.sending, 1);
});

test('a free account gets a receive-only inbox and no campaign assignment', async (t) => {
  const db = d1();
  await db.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, status, created_at)
    VALUES ('n2', 'acct_bob', ?, 'US', 'local', 1, 0, 'active', 0)`).bind(number).run();
  const fake = fakeTelnyx();
  t.mock.method(globalThis, 'fetch', fake.fetchApi);
  const env = { DB: db, TELNYX_API_KEY: 'key', CANONICAL_HOST: 'call4.me', TEXT_CAMPAIGN_ID: campaign } as unknown as Env;
  const result = await provisionTextNumber(env, { id: 'n2', phone_number: number });
  assert.equal(result.paid, false);
  assert.equal(result.sending, false);
  assert.equal(result.campaignStatus, 'no payment');
  assert.equal(fake.assignments.size, 0);
  assert.equal((await db.prepare('SELECT sending FROM sms_inboxes WHERE number_id = ?').bind('n2').first<{ sending: number }>())?.sending, 0);
});
