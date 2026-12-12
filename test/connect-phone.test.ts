import assert from 'node:assert/strict';
import test from 'node:test';
import type { Account } from '../src/server/services/accounts';
import { CallError, calls, type PlaceCallInput } from '../src/server/services/calls';
import { d1 } from './sqlite-d1';

const alice = { id: 'acct_alice', email: 'alice@example.com', display_name: 'Alice', key_prefix: null, created_at: 0, zdr: 0 } as unknown as Account;
const call: PlaceCallInput = { to: '+1 415 555 0123', business: 'Rosa', category: 'general', goal: 'Ask their hours', details: { questions: 'What are your hours?' } };

async function setup(profile: Record<string, string>) {
  const db = d1();
  await db.prepare(`INSERT INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES ('l1', 'acct_alice', 1000, 'topup', 'test:topup', 'card', 0)`).run();
  await db.prepare(`INSERT INTO profiles (account_id, fields, updated_at) VALUES ('acct_alice', ?, 0)`).bind(JSON.stringify(profile)).run();
  return db;
}

test('connecting the user with no phone to ring them is refused before any hold or credits are taken', async () => {
  const db = await setup({ full_name: 'Alice Smith' });
  for (const ask of [{ connect_when: 'as soon as a person picks up' }, { listen_in: true }]) {
    await assert.rejects(
      calls(db).create(alice, { ...call, ...ask }, 25),
      // Asking for the phone comes first: dropping the connect is only for a user who won't join.
      (e) => e instanceof CallError && e.status === 422 && /Ask the user for the number.*details\.phone/.test(e.message) && /only if the user says they won't join/.test(e.message),
    );
  }
  assert.equal((await db.prepare(`SELECT count(*) AS n FROM calls`).first<{ n: number }>())!.n, 0);
  assert.equal((await db.prepare(`SELECT SUM(amount_cents) AS b FROM ledger`).first<{ b: number }>())!.b, 1000);
});

test('the phone given for the call is the one rung, ahead of the profile', async () => {
  const db = await setup({ full_name: 'Alice Smith', phone: '(925) 555-0100' });
  const { personPhone, personName } = await calls(db).create(alice, { ...call, connect_when: 'as soon as a person picks up', details: { ...call.details, phone: '973 555 0136' } }, 25);
  assert.equal(personPhone, '+19735550136');
  assert.equal(personName, null);
});

test('a call for someone else rings the owner from their profile, never the phone given for that person', async () => {
  const db = await setup({ full_name: 'Alice Smith', phone: '(925) 555-0100' });
  const { personPhone } = await calls(db).create(alice, { ...call, on_behalf_of: 'Bob Jones', connect_when: 'as soon as a person picks up', details: { ...call.details, phone: '973 555 0136' } }, 25);
  assert.equal(personPhone, '+19255550100');
});

test('a call that never connects the user needs no phone', async () => {
  const db = await setup({ full_name: 'Alice Smith' });
  const { personPhone } = await calls(db).create(alice, call, 25);
  assert.equal(personPhone, null);
});

// Dec 12, 2026: a team's calls placed on one account needed a colleague, not the account owner,
// rung whenever a business asked for a person.
test('a call can name someone else to join, rung ahead of every phone of the owner', async () => {
  const db = await setup({ full_name: 'Alice Smith', phone: '(925) 555-0100' });
  const named = await calls(db).create(alice, { ...call, connect_number: '(714) 555-0199', connect_name: 'Sam Lee', details: { ...call.details, phone: '973 555 0136' } }, 25);
  assert.deepEqual([named.personPhone, named.personName], ['+17145550199', 'Sam Lee']);
  // Kept on the call, so a callback about it rings them too.
  assert.deepEqual(JSON.parse(named.call.brief), { ...JSON.parse(named.call.brief), connect_number: '+17145550199', connect_name: 'Sam Lee' });
  // Unnamed, it's the person the call is for.
  const unnamed = await calls(db).create(alice, { ...call, on_behalf_of: 'Bob Jones', connect_number: '(714) 555-0199' }, 25);
  assert.deepEqual([unnamed.personPhone, unnamed.personName], ['+17145550199', 'Bob Jones']);
});

test('connect_number lets the user be connected with no phone of their own', async () => {
  const db = await setup({ full_name: 'Alice Smith' });
  const { personPhone } = await calls(db).create(alice, { ...call, connect_when: 'if they need a person', connect_number: '+1 714 555 0199', connect_name: 'Sam Lee' }, 25);
  assert.equal(personPhone, '+17145550199');
});

test('a connect_number that cannot be rung, or a connect_name without one, is refused before any hold', async () => {
  const db = await setup({ full_name: 'Alice Smith', phone: '(925) 555-0100' });
  await assert.rejects(calls(db).create(alice, { ...call, connect_number: '12' }, 25), (e) => e instanceof CallError && /^connect_number: /.test(e.message));
  await assert.rejects(calls(db).create(alice, { ...call, connect_name: 'Sam Lee' }, 25), (e) => e instanceof CallError && e.status === 422 && /^connect_name: pass connect_number/.test(e.message));
  assert.equal((await db.prepare(`SELECT count(*) AS n FROM calls`).first<{ n: number }>())!.n, 0);
});

test('the caller still works for the owner, and names who joins in their place', async () => {
  const { callInstructions } = await import('../src/server/voice/prompt');
  const brief = {
    owner: 'Alice Smith', assistantName: null, callingAs: null, onBehalfOf: 'Alice Smith', business: 'Rosa', goal: 'Ask their hours', facts: '', flexibility: '',
    callbackNumber: '+14155550100', callbackRingsOwner: false, connectWhen: null, voice: 'marin', localTime: null, today: 'Saturday, December 12, 2026',
  } as const;
  const text = callInstructions({ ...brief, joiner: 'Sam Lee' });
  assert.match(text, /You are Alice Smith's assistant\./);
  assert.match(text, /insist on speaking to Alice Smith or Sam Lee directly\. Say "one sec" and hand off: Sam Lee joins in Alice Smith's place\. While Sam Lee's phone rings/);
  assert.match(text, /ring Sam Lee and patch them into this call;/);
  assert.match(text, /- Sam Lee: /);
  assert.equal(callInstructions({ ...brief, joiner: 'Alice Smith' }), callInstructions(brief));
});
