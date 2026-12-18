import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { nameForms, PersonGuard, principalNames } from '../src/server/voice/person-guard';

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
 * call_zhl3rruh02i6oiok (Dec 17, 2026): our caller told an insurer's rep it was bringing the customer
 * on, its back office asked the customer a question instead, nothing rang them, and asked "is this
 * [name]?" the caller said "Yes" and "Yeah, this is [name]". Made-up names here.
 */
const said = (guard: PersonGuard, ...lines: [who: 'them' | 'caller', text: string][]) =>
  lines.map(([who, text]) => (who === 'them' ? (guard.them(text), null) : guard.caller(text))).filter(Boolean);

test("a name's forms are its own words, whole and first", () => {
  assert.deepEqual(nameForms(['Dana Whitfield']), ['Dana Whitfield', 'Dana']);
  assert.deepEqual(nameForms(['my boss Priya']), ['Priya']);
  assert.deepEqual(nameForms(['dana whitfield']), ['dana whitfield', 'dana']);
  // dialer.ts's stand-ins for an account with no name are descriptions, never names.
  assert.deepEqual(nameForms(['the account owner', 'the person you reached', 'my boss']), []);
  assert.deepEqual(said(new PersonGuard(['the account owner']), ['them', 'Is this the account owner?'], ['caller', "Yes, this is the account owner's assistant."]), []);
});

test("the people the caller works for leave out any name it goes by itself", () => {
  assert.deepEqual(principalNames(['Alex Rivera', 'Dana Whitfield', null], ['Alex', null]), ['Dana Whitfield']);
  assert.deepEqual(principalNames(['Dana Whitfield', 'Dana Whitfield'], [undefined, 'Acme Plumbing']), ['Dana Whitfield']);
});

test('promising to bring the person onto the call is heard, and other uses of the same words are not', () => {
  for (const line of [
    "One sec, I'm gonna bring Dana on.",
    'Let me get Dana Whitfield on the line.',
    "I'm getting them on the line now to verify the account.",
    'Let me patch Dana in.',
    "I'll loop in Dana.",
    "I'm going to connect you with Dana.",
    "I'll bring her on now so she can authorize it.",
  ]) assert.deepEqual(said(new PersonGuard(['Dana Whitfield']), ['caller', line]), [{ kind: 'join_promised' }], line);
  for (const line of [
    'Let me get her in for Tuesday at three.',
    "I'll get them on the schedule for next week.",
    "Dana can't join the call right now.",
    'Want me to bring Dana on?',
    "I'm Dana's assistant, calling about a quote.",
    // Not now: once something else has happened (an airline's virtual agent, a rep looking up an account).
    "And then I'll patch in Dana to verify.",
    "I'm gonna get Dana on the line once you have his info pulled up.",
    // Said to a phone menu: the back office rings them once a person picks up.
    "Sure thing, I'll get Dana on the call as soon as I can.",
  ]) assert.deepEqual(said(new PersonGuard(['Dana Whitfield']), ['caller', line]), [], line);
  // A promise cut off by the line is dropped, not glued to what the caller says next.
  assert.deepEqual(said(new PersonGuard(['Dana Whitfield']),
    ['caller', "I'm getting Dana on the line now"], ['them', "I'm having trouble hearing you, putting you through to an agent"], ['caller', "Hi, I'm back on for Dana."]), []);
});

test("answering to the person's name is a claim to be them; working for them is not", () => {
  const g = new PersonGuard(['Dana Whitfield']);
  assert.deepEqual(said(g, ['them', 'Okay, is this Dana'], ['caller', 'Yes.']), [{ kind: 'claimed', name: 'Dana' }]);
  assert.deepEqual(said(g, ['them', 'Am I speaking with Dana'], ['caller', 'Yeah, this is Da'], ['caller', 'na.']), [{ kind: 'claimed', name: 'Dana' }]);
  for (const [question, answer] of [
    ["Are you Dana's assistant?", 'Yes.'],
    ['Who am I speaking with?', "This is Dana Whitfield's assistant."],
    ['And whose name is the quote under?', "It's Dana Whitfield, D-A-N-A."],
    ['Is this Dana?', "No, I'm calling for Dana."],
    ['Can I get your name?', "Sure, I'm Jordan, Dana's assistant."],
    // Names that run on before the "'s", all from one week's calls to Dec 17, 2026.
    ['Hello?', "Hi, I'm Dana van der Berg's assistant, and this call is recorded."],
    ['Hello?', "Hi, I'm Dana (Dee G.)'s AI assistant, and this call is recorded."],
    ['Hello?', "I'm Dana Whitfield Jr.'s AI assistant. Is that alright?"],
  ]) assert.deepEqual(said(new PersonGuard(['Dana Whitfield']), ['them', question], ['caller', answer]), [], `${question} / ${answer}`);
  assert.deepEqual(said(new PersonGuard(['Dana Whitfield']), ['them', 'Is this Mr. Whitfield?'], ['caller', 'Yes, it is.']), [{ kind: 'claimed', name: 'Whitfield' }]);
  // Speaking as them, unasked, while their phone rang (call_njvrc1dl1ugwa43t, Dec 2026).
  assert.deepEqual(said(new PersonGuard(['Dana Whitfield']), ['them', 'Okay'], ['caller', 'Hey Sam, thanks for taking my call. Uh, this is Dana. I handle the account.']), [{ kind: 'claimed', name: 'Dana' }]);
  // A call screener's "Please" in the middle doesn't make a fresh sentence of the rest.
  assert.deepEqual(said(new PersonGuard(['Dana Whitfield']),
    ['caller', "Hi, I'm Dana Whitfield's"], ['them', 'Please'], ['caller', 'assistant'], ['them', "say who you are and why you're calling"],
    ['caller', "I'm Dana Whitfield's assistant, calling for Dana with a pickup update."]), []);
  // A yes later on answers whatever they asked since.
  assert.deepEqual(said(new PersonGuard(['Dana Whitfield']), ['them', 'Is this Dana?'], ['caller', 'Let me check.'], ['them', 'Can you hold?'], ['caller', 'Yes.']), []);
});

function session(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const values = new Map<string, unknown>();
  const storage = { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => void values.set(key, value), delete: async () => {}, setAlarm: async () => {}, deleteAlarm: async () => {} };
  const env = { DB: { prepare: () => ({ bind: () => ({ run: async () => ({}), first: async () => null }) }) }, OPENAI_API_KEY: 'test-key', TELNYX_API_KEY: 'test-telnyx', TELNYX_CONNECTION_ID: 'conn' } as any;
  const s = new VoiceSession({ storage, waitUntil() {} } as any, env) as any;
  s.setup = {
    callId: 'call_promise', controlId: 'business-leg', instructions: 'Test instructions', backOffice: 'Test tools', voice: 'marin', maxSeconds: 1200, redact: [],
    principals: ['Dana Whitfield'],
    person: { name: 'Dana Whitfield', phone: '+17075550100', from: '+16165550100', webhookUrl: 'https://call4.me/webhooks/telnyx' },
  };
  s.answered = true;
  s.answeredAt = Date.now();
  s.flushTimer = 1;
  const told: any[] = [];
  s.sendLive = (message: unknown) => void told.push(message);
  const dials: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    assert.match(url, /^https:\/\/api\.telnyx\.com\//, 'never call a real business or model');
    if (url.endsWith('/v2/calls') && init?.method === 'POST') {
      dials.push(JSON.parse(String(init.body)).to);
      return Response.json({ data: { call_control_id: `person-leg-${dials.length}` } });
    }
    return Response.json({ data: {} });
  });
  const them = (delta: string) => s.onLive(JSON.stringify({ type: 'session.input_transcript.delta', delta }));
  const caller = (delta: string) => s.onLive(JSON.stringify({ type: 'session.output_transcript.delta', delta }));
  const commentary = () => told.filter((m) => m.type === 'session.commentary.append').map((m) => m.content as string);
  return { s, them, caller, dials, commentary };
}

const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

test('a caller that says it is bringing the person on, with nothing ringing them, has them rung', async (t) => {
  const h = session(t);
  // The back office took the hand-off for a question to the person, which holds it (session.ts askUser).
  h.s.toolsRunning = 1;
  await h.them("Unfortunately I can't verify the quote with that information.");
  await h.caller("One sec, I'm gonna bring Dana on.");
  t.mock.timers.tick(5_000);
  await settle();
  assert.deepEqual(h.dials, [], 'the back office gets a few seconds to ring them itself');
  t.mock.timers.tick(1_500);
  await settle();
  assert.deepEqual(h.dials, ['+17075550100']);
  assert.match(h.commentary().at(-1)!, /Dana Whitfield's phone is ringing to join the call/);
  // Saying who's joining while the phone rings promises nothing new.
  await h.caller("I'm getting Dana Whitfield, the customer, on the line now to verify the quote.");
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(h.dials.length, 1);
});

test('a ring the back office started in time is the only one', async (t) => {
  const h = session(t);
  await h.caller("One sec, I'm gonna bring Dana on.");
  await h.s.runTool({ call_id: 'connect', name: 'connect_person', arguments: '{}' });
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(h.dials.length, 1);
});

test('with no phone to ring them on, the caller is told to set its promise straight', async (t) => {
  const h = session(t);
  h.s.setup.person.phone = null;
  await h.caller("Let me get Dana on the line.");
  t.mock.timers.tick(7_000);
  await settle();
  assert.deepEqual(h.dials, []);
  assert.match(h.commentary().at(-1)!, /can't be rung to join this call/);
});

test("a caller answering to the person's name is told at once to set it straight", async (t) => {
  const h = session(t);
  await h.them('Okay, is this Dana');
  await h.caller('Yes.');
  assert.match(h.commentary().at(-1)!, /You just answered as if you were Dana\. You are not Dana, and Dana is not on this call\./);
});
