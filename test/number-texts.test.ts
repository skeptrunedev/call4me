import assert from 'node:assert/strict';
import test from 'node:test';
import { configureTexts } from '../scripts/number-texts';
import { d1 } from './sqlite-d1';

const number = '+12025550112';
const line = { phone_number: number, messaging_profile_id: 'profile', features: { sms: { domestic_two_way: true } } };
const profile = { id: 'profile', enabled: true, webhook_api_version: '2', webhook_url: 'https://call4.me/webhooks/telnyx/messages', whitelisted_destinations: ['US'] };

function provider(options: { line?: object; profile?: object; shared?: boolean; duringRead?: () => Promise<void> } = {}): typeof fetch {
  return async (input, init) => {
    assert.equal(init?.method, 'GET');
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.telnyx.com');
    if (url.pathname === '/v2/phone_numbers/messaging') {
      assert.equal(url.searchParams.get('filter[phone_number]'), number);
      await options.duringRead?.();
      return Response.json({ data: [{ ...line, ...options.line }] });
    }
    if (url.pathname === '/v2/messaging_profiles/profile') return Response.json({ data: { ...profile, ...options.profile } });
    assert.equal(url.pathname, '/v2/messaging_profiles/profile/phone_numbers');
    return Response.json({ data: options.shared ? [line, { phone_number: '+12025550113' }] : [line] });
  };
}

async function setup() {
  const db = d1();
  await db.prepare(`INSERT INTO numbers (id, account_id, phone_number, country, number_type, included, monthly_cents, status, created_at)
    VALUES ('line', 'acct_alice', ?, 'US', 'local', 0, 100, 'active', 0)`).bind(number).run();
  const run = (mode: string, flags: string[], api = provider()) => configureTexts(db, [number, mode], new Set(flags), 'key', api);
  const inbox = () => db.prepare('SELECT * FROM sms_inboxes WHERE number_id = ?').bind('line').first<{ id: string; sending: number }>();
  return { db, run, inbox };
}

test('texts requires approval to send, preserves history on mode changes and deletes it only on confirmed off', async () => {
  const { db, run, inbox } = await setup();
  assert.match(await run('send', []), /--sender-approved/);
  assert.equal(await inbox(), null);
  await assert.rejects(run('send', ['--yes']), /--sender-approved/);
  await run('receive', ['--yes']);
  const first = await inbox();
  assert.equal(first?.sending, 0);
  await db.prepare(`INSERT INTO sms_messages (inbox_id, peer, provider_id, body_sealed, status, created_at)
    VALUES (?, '+12025550113', 'msg', 'sealed', 'received', 1)`).bind(first!.id).run();
  await run('send', ['--yes', '--sender-approved']);
  assert.deepEqual({ ...await inbox() }, { ...first, sending: 1 });
  await run('receive', ['--yes']);
  assert.deepEqual(await inbox(), first);
  const noCarrier = async () => { throw new Error('off must work without carrier access'); };
  assert.match(await run('off', [], noCarrier), /permanently delete/);
  assert.ok(await db.prepare('SELECT 1 FROM sms_messages').first());
  await run('off', ['--yes'], noCarrier);
  assert.equal(await inbox(), null);
  assert.equal(await db.prepare('SELECT 1 FROM sms_messages').first(), null);
  assert.equal(await db.prepare('SELECT 1 FROM sms_threads').first(), null);
});

test('texts rejects a wrong profile, webhook, capability or assignment before enabling a number', async () => {
  const { db, run, inbox } = await setup();
  const enable = (api: typeof fetch) => run('receive', ['--yes'], api);
  await assert.rejects(enable(provider({ line: { features: {} } })), /two way SMS/);
  await assert.rejects(enable(provider({ line: { messaging_profile_id: null } })), /needs a Telnyx/);
  await assert.rejects(enable(provider({ profile: { enabled: false } })), /must be enabled/);
  await assert.rejects(enable(provider({ shared: true })), /dedicated/);
  await assert.rejects(run('receive', ['--yes', '--staging']), /callbay-staging/);
  await assert.rejects(run('send', ['--yes', '--sender-approved'], provider({ line: { test_mode: true } })), /test mode/);
  await assert.rejects(configureTexts(db, [number + 'abc', 'receive'], new Set(['--yes']), 'key', provider()), /usage/);
  const privateMode = provider({ duringRead: async () => { await db.exec("UPDATE accounts SET zdr = 1 WHERE id = 'acct_alice'"); } });
  await assert.rejects(enable(privateMode), /changed/);
  await assert.rejects(enable(provider()), /zero data retention/);
  await db.exec("UPDATE accounts SET zdr = 0 WHERE id = 'acct_alice'");
  const moved = provider({ duringRead: async () => { await db.exec("UPDATE numbers SET account_id = 'acct_bob' WHERE id = 'line'"); } });
  await assert.rejects(enable(moved), /changed/);
  assert.equal(await inbox(), null);
  for (const change of ['shared = 1', "shared = 0, status = 'pending'", "status = 'active', number_type = 'toll_free'"]) {
    await db.exec(`UPDATE numbers SET ${change} WHERE id = 'line'`);
    await assert.rejects(enable(provider()), /active, unshared US local/);
  }
});

test('texts allow the free included US local number', async () => {
  const { db, run, inbox } = await setup();
  await db.exec("UPDATE numbers SET included = 1 WHERE id = 'line'");
  await run('send', ['--yes', '--sender-approved']);
  assert.equal((await inbox())?.sending, 1);
});
