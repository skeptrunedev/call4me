import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { d1 } from './sqlite-d1';
import { MenuRecovery } from '../src/server/voice/handoff';
import { machineEventOf } from '../src/server/voice/voicemail';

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

class Socket extends EventTarget {
  static OPEN = 1;
  readyState = 1;
  sent: any[] = [];
  accept() {}
  send(value: string) { this.sent.push(JSON.parse(value)); }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  message(value: unknown) {
    const event = new Event('message');
    Object.defineProperty(event, 'data', { value: JSON.stringify(value) });
    this.dispatchEvent(event);
  }
}
Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const values = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => { values.set(key, value); },
    delete: async (keys: string | string[]) => { for (const key of typeof keys === 'string' ? [keys] : keys) values.delete(key); },
    deleteAll: async () => { values.clear(); },
    setAlarm: async (at: number) => { values.set('alarm', at); },
    deleteAlarm: async () => { values.delete('alarm'); },
  };
  const env = { DB: d1(), OPENAI_API_KEY: 'test-key' } as any;
  const session = new VoiceSession({ storage, waitUntil() {} } as any, env) as any;
  session.setup = { callId: 'recovery_test', instructions: 'Test instructions', backOffice: 'Test tools', voice: 'marin', maxSeconds: 1200, redact: [], pricePerMinuteCents: 25 };
  session.answered = true;
  session.answeredAt = Date.now();
  session.transcriptComplete = true;
  const phone = new Socket();
  session.attachPhone(phone);
  const opens: { socket: Socket; response: ReturnType<typeof deferred<Response>> }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    assert.equal(String(input), 'https://api.openai.com/v1/live/sessions');
    const open = { socket: new Socket(), response: deferred<Response>() };
    opens.push(open);
    return open.response.promise;
  });
  const connected = (index: number) => {
    opens[index].response.resolve({ status: 101, webSocket: opens[index].socket } as any);
    return opens[index].socket;
  };
  const untilOpened = async (count: number) => {
    for (let i = 0; i < 50 && opens.length < count; i++) await Promise.resolve();
    assert.equal(opens.length, count);
  };
  return { session, phone, opens, connected, untilOpened, values, storage, env };
}

// 20ms G.711 μ-law frames, as Telnyx and GPT-Live both stream them nonstop: 0xFF is silence, 0x00 full scale.
const QUIET = btoa('\xff'.repeat(160));
const LOUD = btoa('\x00'.repeat(160));

const MIN = 60_000;

const settle = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/**
 * An outbound call whose voice session GPT-Live started at pickup, expiring two hours later as
 * every session does. `said` puts words on the line from `socket`'s session, `line` runs the
 * phone a second at a time (`loud` for hold music) and `marks` is what the session logged.
 */
async function liveCall(t: TestContext) {
  const log = t.mock.method(console, 'log', () => {});
  const h = harness(t);
  h.session.setup.maxSeconds = 4 * 60 * 60;
  const starting = h.session.startLive();
  await h.untilOpened(1);
  const live = h.connected(0);
  await starting;
  live.message({ type: 'session.started', session: { id: 'live_first', expires_at: (Date.now() + 120 * MIN) / 1000 } });
  await settle();
  const said = async (socket: Socket, role: 'them' | 'caller', delta: string) => {
    socket.message({ type: role === 'them' ? 'session.input_transcript.delta' : 'session.output_transcript.delta', delta });
    await settle();
  };
  const line = (ms: number, loud = false) => {
    for (let at = 0; at < ms; at += 1_000) {
      h.phone.message({ event: 'media', media: { payload: loud ? LOUD : QUIET } });
      t.mock.timers.tick(1_000);
    }
  };
  const marks = () => log.mock.calls.map((c: any) => String(c.arguments[0]));
  const nudges = (socket: Socket) => socket.sent.filter((m) => m.type === 'session.commentary.append' || m.type === 'session.instructions.append');
  return { h, live, said, line, marks, nudges };
}

const historyOf = (start: any) => start.session.input.map((m: any) => `${m.role}: ${m.content[0].text}`);

test('a voice session that expires mid-call is replaced by one that knows the call, instead of hanging up', async (t) => {
  const { h, live, said, line, marks, nudges } = await liveCall(t);
  const shutdown = t.mock.method(h.session, 'shutdown', async () => {});
  await said(live, 'them', 'Leasing office, this is Sam.');
  await said(live, 'caller', 'Hi Sam, do you have any studios open?');
  await said(live, 'them', 'Let me check what is coming up.');
  line(2 * MIN);
  live.message({ type: 'session.closed', reason: 'expired' });
  await settle();
  line(1_000);
  live.close();
  await h.untilOpened(2);
  const next = h.connected(1);
  await settle();
  assert.equal(shutdown.mock.callCount(), 0);
  assert.equal(h.session.live, next);
  assert.deepEqual(historyOf(next.sent[0]).slice(0, 3), ['user: Leasing office, this is Sam.', 'assistant: Hi Sam, do you have any studios open?', 'user: Let me check what is coming up.']);
  assert.ok(marks().some((m) => /voice session rolled over \(after expired\) at 120s session age/.test(m)));
  // The second of the line while it opened is held for it, as at pickup.
  next.message({ type: 'session.started', session: { id: 'live_second' } });
  await settle();
  assert.deepEqual(next.sent.filter((m) => m.type === 'session.input_audio.append'), [{ type: 'session.input_audio.append', audio: QUIET }]);
  next.message({ type: 'session.output_audio.delta', delta: 'AAAA' });
  assert.deepEqual(h.phone.sent.at(-1), { event: 'media', media: { payload: 'AAAA' } });
  line(10_000);
  assert.deepEqual(nudges(next), []);
});

/** Runs the phone `ms` milliseconds, its stream carrying audio (`loud` for someone talking), as a live line does. */
const ringOn = (h: ReturnType<typeof harness>, t: TestContext, ms: number, loud = false) => {
  for (let at = 0; at < ms; at += 500) {
    h.phone.message({ event: 'media', media: { payload: loud ? LOUD : QUIET } });
    t.mock.timers.tick(Math.min(500, ms - at));
  }
};

test('a call whose voice sockets all drop before a session starts fails unbilled after three, instead of dialing on', async (t) => {
  t.mock.method(console, 'log', () => {});
  const h = harness(t);
  const fail = t.mock.method(h.session, 'fail', async () => {});
  void h.session.startLive();
  for (let i = 0; i < 3; i++) {
    await settle();
    await h.untilOpened(i + 1);
    const socket = h.connected(i);
    await settle();
    ringOn(h, t, 2_800);
    socket.close();
    await settle();
  }
  assert.equal(h.opens.length, 3);
  assert.equal(fail.mock.callCount(), 1);
  assert.match(String(fail.mock.calls[0].arguments[0]), /the voice model disconnected before its session started/);
});

// "Do not leave a voicemail", which the voice model broke on 3 of 15 calls in three days. The greetings are theirs.
const TOYS = 'Thank you for calling Five Little Monkeys. For all other questions, please leave us a message and we will return it as soon as we can';
for (const [name, them, noVoicemail, hangsUp] of [
  ['the toy store, with no beep', [TOYS], true, true],
  ['a garage', ['You have reached Rincon Central Garage. Currently, we are not available to take your call. But please leave your name, number and brief message. We\'ll get back to you as soon as we can. Thank you'], true, true],
  ['a forwarded line', ['Forwarded to voicemail. The person you\'re trying to reach is not available. At the tone, please record your message. When you have finished recording, you may hang up'], true, true],
  ['the same greeting on a task that allows a message', [TOYS], false, false],
  ['someone picking up after the greeting', [TOYS, ' Hello?'], true, false],
  ['a queue that offers a message', ['All agents are busy. Please leave us a message after the tone, or stay on the line and someone will be with you'], true, false],
  ['a menu option for a message', ['To leave us a message, press 3. To speak to a sales associate, press 2'], true, false],
  ['a screener', ['Please record your name and reason for calling, and I\'ll see if this person is available'], true, false],
] as [string, string[], boolean, boolean][]) {
  test(`a call that may leave no voicemail ${hangsUp ? 'hangs up without a word' : 'stays up'}: ${name}`, async (t) => {
    const { h, live, said } = await liveCall(t);
    const shutdown = t.mock.method(h.session, 'shutdown', async () => {});
    h.session.setup.noVoicemail = noVoicemail;
    await h.session.machineDetected('machine');
    for (const words of them) {
      ringOn(h, t, 1_000, true);
      await said(live, 'them', words);
    }
    const heard = h.phone.sent.length;
    live.message({ type: 'session.output_audio.delta', delta: LOUD });
    await said(live, 'caller', 'Hi, just calling to check whether you have Monopoly in stock.');
    if (hangsUp) assert.equal(h.phone.sent.length, heard, 'the caller was heard');
    ringOn(h, t, 3_000);
    await settle();
    assert.equal(shutdown.mock.callCount(), hangsUp ? 1 : 0);
  });
}

// Told at the beep to leave "the callback number, unless the task says not to", the caller gave it on 19 of 20 test messages whose task said not to.
for (const noNumber of [true, false]) {
  test(`the note at a voicemail's beep ${noNumber ? 'asks for no number when the task rules it out' : 'asks for the callback number'}`, async (t) => {
    const { h, nudges, live } = await liveCall(t);
    Object.assign(h.session.setup, { voicemailRule: 'the task', noVoicemail: false, noVoicemailNumber: noNumber });
    await h.session.machineDetected('greeting_ended');
    await settle();
    const note = nudges(live).at(-1).content;
    assert.match(note, /leave your message now/);
    assert.equal(/5\) the callback number/.test(note), !noNumber);
  });
}

// Turkish recordings from our calls. Missed as a menu, the customs office's was spoken into.
for (const [name, heard, waiting] of [
  ["a menu with digits", "Aradığınız kişinin dahili numarasını biliyorsanız tuşlayınız. Bilmiyorsanız giriş tescil için 4'ü, çıkış tescil için 5'i, ambar destek birimi için 6'yı, operatöre bağlanmak için lütfen 0'ı tuşlayınız", true],
  ['a menu with words', 'Le Vapeur Magic için biri, The Grace İstanbul için ikiyi, Sea Limo deniz taksi için üçü, Port Bosphorus için dördü tuşlayınız', true],
  ['an extension or the operator', 'Dahili numarayı biliyorsanız lütfen tuşlayınız. Bilmiyorsanız operatöre bağlanmak için lütfen bekleyiniz', false],
  ['a person after the menu', "Operatöre bağlanmak için lütfen 0'ı tuşlayınız\nAlo", false],
  ['a person reading out a number', 'Tamam, bu numarasını verebilirim. Sıfır üç yüz on iki', false],
] as [string, string, boolean][]) {
  test(`Turkish: ${name} ${waiting ? 'waits on a key' : 'waits on no key'}`, () => {
    const menu = new MenuRecovery();
    menu.observe(heard, Date.now());
    assert.equal(menu.awaitingKey(), waiting);
  });
}

test('a word our caller says over the menu never splits the word being spoken', () => {
  const menu = new MenuRecovery();
  menu.observe("Aradığınız kişinin dahili numarasını biliyorsanız tuşlayınız.", 1_000);
  menu.checked(menu.snapshot());
  menu.observe(" Bilmiyorsanız, giriş tescil için 4'ü, çıkış tescil için 5'i, operatöre bağlanmak için lütfen 0'ı tuş", 2_000);
  menu.observeCaller('Evet', 2_100);
  menu.observe('layınız', 2_200);
  assert.equal(menu.pending()?.reason, 'menu');
});

// Keys a menu doesn't hear go out the other way next (keysSwapped). The spam check is XL Smart's, as transcribed.
for (const [name, prompts, keys, unheard] of [
  ['a spam check asking for a new key each time', ['Customer Service XL Smart, please press seven to continue your call to designated number', ' This is Anti-Spam Service XL Smart. Please press 9 to continue your call to designated number', ' This is Anti-Spam Service XL Smart. Please press 3 to continue your call to designated number'], ['7', '9', '3'], [true, true]],
  ['a menu playing again', ['For sales, press 1. For support, press 2.', ' For sales, press 1. For support, press 2.'], ['2', '2'], [true]],
  ['Emirates saying it did not recognize one', ['Thank you for calling Emirates. For English, press 1. للغة العربية، الرجاء الضغط على الرقم 2', " Sorry, we didn't recognize that. Please try again. For English, press 1 للغة العربية، الرجاء الضغط على الرقم 2"], ['1', '1'], [true]],
  ['Emirates rejecting one, pressed again before the rest is transcribed', ['Thank you for calling Emirates\nFor English, press one للغة العربية الرجاء الضغط على الرقم اثنان', " Sorry, we didn't recognize that. Please try again. For English, press one"], ['1', '1'], [true]],
  ['a rejection that moves on to another menu', ['For English, press one', " Sorry, we didn't get that. For reservations, press one"], ['1', '1'], [false]],
  ['a rejected key followed by another choice', ["If you're an Emirates Skywards member, press 1. If you're a travel agent, press 2. For anything else, press the star key", " Sorry, we didn't recognize that. Please try again. If you're an Emirates Skywards member, press 1. If you're a travel agent, press 2. For anything else, press the star key"], ['*', '2'], [true]],
  ['a submenu after a welcome', ['Thank you for calling. To continue in English, press 1.', ' Great. For reservations, press 1. For baggage, press 2. For anything else, press 3.'], ['1', '1'], [false]],
  ['a submenu', ['To continue in English, press 1.', ' For questions about an existing order, press 2.'], ['1', '2'], [false]],
  ['another choice from the same menu', ['For sales, press 1. For support, press 2.', ' For sales, press 1. For support, press 2.'], ['1', '2'], [false]],
] as [string, string[], string[], boolean[]][]) {
  test(`a key counts as ${unheard[0] ? 'not heard' : 'heard'} after ${name}`, () => {
    const menu = new MenuRecovery();
    const got = prompts.map((prompt, i) => {
      menu.observe(prompt, i * 15_000);
      // The back office is started on the menu before its key comes, as on a call.
      menu.checked(menu.snapshot());
      const notHeard = menu.keyNotHeard(keys[i]);
      menu.submitted(keys[i], menu.snapshot(), i * 15_000 + 5_000);
      return notHeard;
    });
    assert.deepEqual(got, [false, ...unheard]);
  });
}
