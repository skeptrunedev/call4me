import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { JOIN_WAIT_MS, joinDelay, ringingMessage } from '../src/server/voice/person';
import { d1 } from './sqlite-d1';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      const module = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }';
      return { url: `data:text/javascript,${encodeURIComponent(module)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { VoiceSession } = await import('../src/server/voice/session');

/**
 * call_yxsbo2wdmpee1i9d (Central Collection Unit, Dec 1): James asked to be rung in once a live agent
 * answered. Missy picked up, the connect condition rang him, our caller said only "Yeah, just getting
 * James on the line", and he came on 9s later to an agent who didn't know who he was; she asked for
 * his account number and SSN, then refused the call. Reproduced on staging with npm run
 * staging:handoff-briefing-test before the fix: the test phone picked up 2.5s after the ring, with
 * the caller silent.
 */
const ring = 1_000_000;

test('someone who picks up before the caller has said anything waits for it, a few seconds at most', () => {
  const answeredAt = ring + 2_500;
  const wait = joinDelay({ now: answeredAt, ringingAt: ring, answeredAt, speechEndsAt: ring - 4_000, spokeSinceRing: false });
  assert.equal(wait, 2_500, 'joins 5s after the ring if the caller never starts');
});

test('someone who picks up while the caller is saying who they are joins once it has finished', () => {
  const answeredAt = ring + 3_000;
  const wait = joinDelay({ now: answeredAt, ringingAt: ring, answeredAt, speechEndsAt: ring + 6_000, spokeSinceRing: true });
  assert.equal(wait, 3_700, 'after the line plays out and a beat of quiet');
});

test('someone who picks up after the caller has said it joins at once', () => {
  const answeredAt = ring + 9_000;
  assert.equal(joinDelay({ now: answeredAt, ringingAt: ring, answeredAt, speechEndsAt: ring + 6_000, spokeSinceRing: true }), 0);
});

test(`nobody waits more than ${JOIN_WAIT_MS / 1000}s after picking up, however long the caller talks`, () => {
  const answeredAt = ring + 1_000;
  assert.equal(joinDelay({ now: answeredAt, ringingAt: ring, answeredAt, speechEndsAt: ring + 60_000, spokeSinceRing: true }), JOIN_WAIT_MS);
  assert.equal(joinDelay({ now: answeredAt + JOIN_WAIT_MS, ringingAt: ring, answeredAt, speechEndsAt: ring + 60_000, spokeSinceRing: true }), 0);
});

test('the caller is asked to say who is joining, who they are to the call and the reference', () => {
  const said = ringingMessage('James Gaither');
  assert.match(said, /James Gaither's phone is ringing/);
  assert.match(said, /who is joining and why/);
  assert.match(said, /account or reference number from your task/);
});

function session(t: TestContext) {
  const values = new Map<string, unknown>();
  const storage = { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async () => {}, deleteAll: async () => {}, setAlarm: async () => {}, deleteAlarm: async () => {} };
  const env = { DB: d1(), OPENAI_API_KEY: 'test-key', TELNYX_API_KEY: 'test-telnyx', TELNYX_CONNECTION_ID: 'conn' } as any;
  const s = new VoiceSession({ storage, waitUntil() {} } as any, env) as any;
  s.setup = {
    callId: 'call_briefing', controlId: 'business-leg', instructions: 'Test instructions', backOffice: 'Test tools', voice: 'marin', maxSeconds: 1200, redact: [],
    person: { name: 'James Gaither', phone: '+17075550100', from: '+16165550100', webhookUrl: 'https://call4.me/webhooks/telnyx' },
  };
  s.answered = true;
  s.answeredAt = Date.now();
  const told: string[] = [];
  s.sendLive = (message: unknown) => { told.push(JSON.stringify(message)); };
  const roles: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/v2/calls') && init?.method === 'POST') return Response.json({ data: { call_control_id: 'person-leg' } });
    if (url.endsWith('/switch_supervisor_role')) roles.push(JSON.parse(String(init?.body)).role);
    return Response.json({ data: {} });
  });
  const post = (path: string, body: unknown = {}) => s.fetch(new Request(`https://session${path}`, { method: 'POST', body: JSON.stringify(body) }));
  return { s, told, roles, post };
}

test('the ring asks the caller to say who is joining, and they come on once it has been said', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: ring });
  const { s, told, roles, post } = session(t);
  await post('/connect-person', { mode: 'join' });
  assert.ok(told.some((m) => m.includes('session.commentary.append') && m.includes("James Gaither's phone is ringing")), `the caller was told: ${told.join(' | ')}`);

  // The caller starts its line a second after the ring; the phone picks up mid-sentence.
  t.mock.timers.tick(1_000);
  s.transcript.push({ role: 'caller', text: "I'm getting James Gaither, the account holder, on the line", at: Date.now() });
  s.speechEndsAt = Date.now() + 4_000;
  t.mock.timers.tick(1_500);
  await post('/person-answered', { leg: 'person-leg' });
  assert.equal(s.personOn, false, 'not on while the caller is still saying who they are');

  t.mock.timers.tick(2_500);
  await Promise.resolve();
  assert.equal(s.personOn, false, 'the line is still playing');
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(250);
    for (let k = 0; k < 20; k++) await Promise.resolve();
  }
  assert.equal(s.personOn, true, 'on once the line has played and the caller is quiet');
  assert.deepEqual(roles, ['barge']);
});
