import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';

const workerModule = `export class DurableObject {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: `data:text/javascript,${encodeURIComponent(workerModule)}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { VoiceSession } = await import('../src/server/voice/session');

class Socket {
  static OPEN = 1;
  readyState = 1;
  sent: any[] = [];
  send(value: string) { this.sent.push(JSON.parse(value)); }
}
Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true });

/** A session set up the way the dialer sets one up, answered, with the voice model's socket open. */
async function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const stored = new Map<string, unknown>();
  const storage = { get: async (k: string) => stored.get(k), put: async (k: string, v: unknown) => void stored.set(k, v) };
  const session = new VoiceSession({ storage } as any, {} as any) as any;
  const setup = { callId: 'numbers_test', redact: [], numbers: ['774722', '08141703'] };
  await session.fetch(new Request('https://session/setup', { method: 'POST', body: JSON.stringify(setup) }));
  session.answered = true;
  session.live = new Socket();
  session.phone = new Socket();
  session.flushTimer = 1; // Transcript persistence is tested elsewhere.
  const caller = (delta: string) => session.onLive(JSON.stringify({ type: 'session.output_transcript.delta', delta }));
  const them = (delta: string) => session.onLive(JSON.stringify({ type: 'session.input_transcript.delta', delta }));
  const corrections = () => session.live.sent.filter((m: any) => m.type === 'session.commentary.append').map((m: any) => m.content as string);
  return { session, caller, them, corrections };
}

test('the caller saying the reservation with a digit missing is told the number to say again, in groups', async (t) => {
  // call_g6i3d5xx6h2vss6m: "seven seven four seven two" for 774722, every time.
  const h = await harness(t);
  await h.caller('Hi, I need to check on a refund for reservation seven seven four seven two');
  assert.deepEqual(h.corrections(), [], 'nothing until the number is finished');
  await h.caller('. The case number');
  assert.equal(h.corrections().length, 1);
  assert.match(h.corrections()[0], /"Sorry, let me say that again: seven seven four, seven two two\."/);
});

test('a number read right gets no correction', async (t) => {
  const h = await harness(t);
  await h.caller('It is reservation seven seven four, seven two two, and case zero eight one four, one seven zero three.');
  await h.them('Okay, thank you.');
  assert.deepEqual(h.corrections(), []);
});

test('their "mm-hmm" in the middle of a number does not split it', async (t) => {
  const h = await harness(t);
  await h.caller('The case is zero eight one four,');
  await h.them('Mm-hmm.');
  await h.caller(' one seven zero three.');
  assert.deepEqual(h.corrections(), []);
  await h.caller(' Sorry, zero eight one four, seven zero three. Thanks');
  assert.equal(h.corrections().length, 1);
  assert.match(h.corrections()[0], /zero eight one four, one seven zero three/);
});

test('while the user is on the call, the caller is not prompted to speak', async (t) => {
  const h = await harness(t);
  h.session.personOn = true;
  await h.them('Reservation seven seven four seven two?');
  await h.caller('Seven seven four seven two.');
  assert.deepEqual(h.corrections(), []);
});
