// Gaido's Seafood (call_5hf6vtmo5p1d34is, 2026-11-12): after Telnyx reconnected the media stream at
// 18:02:37 the replacement stream died without a close reaching the session (Telnyx: streaming.failed
// "disconnected" at 18:03:07). The session kept the dead socket as its phone, heard none of the host's
// minute of talk, and sat silent until the time limit. Harness as in test/voice-recovery.test.ts.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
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

/** 20ms of PCMU silence, as Telnyx streams it: 160 bytes, one a sample. */
const PCMU_SILENCE = Buffer.alloc(160, 0xff).toString('base64');
/** 20ms of G.729, which Telnyx passes through when it can't transcode a call's audio: 20 bytes. */
const G729_FRAME = Buffer.alloc(20, 0x5a).toString('base64');
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
/** How long after a stop Telnyx's streaming.stopped reaches the session: 146-161ms on the calls in ticket 917939. */
const STOPPED_AFTER_MS = 150;
/** Telnyx's streaming.stopped for a stop it took, reaching the session (webhooks.ts) right behind the stop's answer. */
const reportStopped = (session: any) => setImmediate(() => void session.fetch(new Request('https://session/stream-stopped', { method: 'POST' })));
/** `work` run to its end with the clock moving 10ms a step: a reattach waits STREAM_STOPPED_SETTLE_MS after streaming.stopped. */
async function ticking<T>(t: TestContext, work: Promise<T>): Promise<T> {
  let done = false;
  const settled = work.then(() => (done = true), () => (done = true));
  for (let i = 0; i < 500 && !done; i++) {
    await flush();
    if (!done) t.mock.timers.tick(10);
  }
  await settled;
  return work;
}

function harness(t: TestContext, { attached = true } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const values = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => { values.set(key, value); },
    delete: async (keys: string | string[]) => { for (const key of typeof keys === 'string' ? [keys] : keys) values.delete(key); },
    setAlarm: async (at: number) => { values.set('alarm', at); },
    deleteAlarm: async () => { values.delete('alarm'); },
  };
  t.mock.method(console, 'warn', () => {});
  const session = new VoiceSession({ storage, waitUntil() {} } as any, { DB: d1(), OPENAI_API_KEY: 'k' } as any) as any;
  session.setup = { callId: 'dead_stream_test', instructions: 'Test', backOffice: 'Tools', voice: 'marin', maxSeconds: 1200, redact: [] };
  session.answered = true;
  session.answeredAt = Date.now();
  session.transcriptComplete = true;
  session.live = new Socket();
  session.liveReady = true;
  const phone = new Socket();
  if (attached) session.attachPhone(phone);
  const frames = async (ms: number, reply = (_m: any) => {}, payload = PCMU_SILENCE) => {
    for (let at = 0; at < ms; at += 20) {
      phone.message({ event: 'media', media: { payload } });
      t.mock.timers.tick(20);
      await flush();
      for (const m of phone.sent.splice(0)) reply(m);
    }
  };
  const quiet = async (ms: number, reply = (_m: any) => {}) => {
    for (let at = 0; at < ms; at += 100) {
      t.mock.timers.tick(100);
      await flush();
      for (const m of phone.sent.splice(0)) reply(m);
    }
  };
  return { session, phone, values, frames, quiet };
}

test('a phone stream that goes dead mid-call without closing is given up and reattached', async (t) => {
  const h = harness(t);
  await h.frames(3_000);
  assert.equal(h.session.phone, h.phone);
  // Telnyx's side is gone: no frames, no close, and nothing answers.
  await h.quiet(8_000);
  assert.equal(h.session.phone, null, 'the dead socket is no longer the phone');
  assert.equal(h.session.live, null, 'its voice session is dropped with it');
  assert.ok(h.values.has('orphanSince'), 'the heartbeat reattaches the stream or ends the call');
});

test('a far end that stops sending audio keeps its stream when Telnyx still answers', async (t) => {
  const h = harness(t);
  await h.frames(3_000);
  // Silence suppression: no frames, but the stream is up and echoes every mark.
  await h.quiet(30_000, (m) => { if (m.event === 'mark') h.phone.message({ event: 'mark', mark: { name: m.mark.name } }); });
  assert.equal(h.session.phone, h.phone);
  assert.equal(h.values.has('orphanSince'), false);
});

// SoMa Square Apartments (call_ysgg915yqhzdoimc, 2026-11-17): no audio 4s after pickup, and Telnyx
// refused the reattach with "Limit of maximum concurrent bidirectional RTP streaming session
// reached (1)": the dead stream still held the call's one slot, and the call failed.
test("a dead stream is stopped before the call's stream is started again", async (t) => {
  const h = harness(t);
  const db = h.session.env.DB;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'in_progress', 0, ?)`).bind(Date.now()).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  const telnyx: { path: string; body: any }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    telnyx.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
    // Nothing left to stop is refused, and the stream starts anyway.
    if (path.endsWith('/streaming_stop')) return new Response(JSON.stringify({ errors: [{ detail: 'no stream to stop' }] }), { status: 422 });
    return new Response('{}', { status: 200 });
  });
  await h.frames(3_000);
  await h.quiet(8_000);
  assert.equal(h.session.phone, null);
  await h.session.alarm();
  assert.deepEqual(
    telnyx.map((r) => r.path),
    ['/v2/calls/v3%3Acontrol/actions/streaming_stop', '/v2/calls/v3%3Acontrol/actions/streaming_start'],
  );
  assert.deepEqual(telnyx[0].body, {}, 'every stream on the call, not one by id');
  assert.equal(telnyx[1].body.stream_url, 'wss://voice.call4.me/voice/stream/dead_stream_test/token');
});

// BendBroadband (call_1ys5e2erdl18dix2, 2026-12-07): the stream died 4s after a menu key, the stop
// went through, and the start 0.1s behind it was still refused with "Limit of maximum concurrent
// bidirectional RTP streaming session reached (1)": Telnyx frees the slot a moment after the stop
// answers. That was the call's one reattach, and it failed 15s later.
test('a start refused because the stopped stream still holds the slot is asked again', async (t) => {
  const h = harness(t);
  const db = h.session.env.DB;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'in_progress', 0, ?)`).bind(Date.now()).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  const telnyx: string[] = [];
  let slotFreeAt = Infinity;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const action = new URL(String(input)).pathname.replace('/v2/calls/v3%3Acontrol/actions/', '');
    telnyx.push(action);
    if (action === 'streaming_stop') {
      slotFreeAt = Date.now() + 500;
      setTimeout(() => void h.session.fetch(new Request('https://session/stream-stopped', { method: 'POST' })), STOPPED_AFTER_MS);
    }
    if (action === 'streaming_start' && Date.now() < slotFreeAt) {
      return new Response(JSON.stringify({ errors: [{ title: 'Unprocessable entity', detail: 'Limit of maximum concurrent bidirectional RTP streaming session reached (1)' }] }), { status: 422 });
    }
    return new Response('{}', { status: 200 });
  });
  await h.frames(3_000);
  await h.quiet(8_000);
  const recovering = h.session.alarm();
  for (let i = 0; i < 100 && telnyx.length < 3; i++) {
    t.mock.timers.tick(100);
    await flush();
  }
  await recovering;
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming_start', 'streaming_start'], 'the start is asked again once the slot is free');
  const row = await db.prepare(`SELECT status FROM calls WHERE id = 'dead_stream_test'`).first();
  assert.equal(row.status, 'in_progress');
});

// Telnyx (ticket 917939, Nov 27): a streaming_start on a leg whose stopped stream it hasn't yet
// reported stopped can bring a stream that connects and never sends a frame. call_qd98c2ncrabt5lma
// (stop at 14:55:03.827 UTC, start .963, streaming.stopped .973) and call_l8cdas3gfxzf1p8q (stop
// 16:05:42.383, start .515, stopped .544) each reattached into silence and failed; call_nmqigvm3ml5lw7uj
// (stop 19:58:30.704, stopped .856, start .874) got its audio back and talked for another hour.
// Telnyx then added (Dec 10) that streaming.stopped can come a few milliseconds before the stop has
// finished inside, and to wait at least 200ms after it before the start.
test("a dead stream's replacement is asked for 200ms after Telnyx reports the old one stopped, not before", async (t) => {
  const h = harness(t);
  const db = h.session.env.DB;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'in_progress', 0, ?)`).bind(Date.now()).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  const telnyx: string[] = [];
  const at: Record<string, number> = {};
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const action = new URL(String(input)).pathname.replace('/v2/calls/v3%3Acontrol/actions/', '');
    telnyx.push(action);
    at[action] = Date.now();
    // As Telnyx does: the stop answers at once, and its webhook follows a moment later.
    if (action === 'streaming_stop') {
      setTimeout(() => {
        telnyx.push('streaming.stopped');
        at['streaming.stopped'] = Date.now();
        void h.session.fetch(new Request('https://session/stream-stopped', { method: 'POST' }));
      }, STOPPED_AFTER_MS);
    }
    return new Response('{}', { status: 200 });
  });
  await h.frames(3_000);
  await h.quiet(8_000);
  const recovering = h.session.alarm();
  for (let i = 0; i < 100 && !telnyx.includes('streaming_start'); i++) {
    t.mock.timers.tick(10);
    await flush();
  }
  await recovering;
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming.stopped', 'streaming_start']);
  assert.ok(at.streaming_start - at['streaming.stopped'] >= 200, `started ${at.streaming_start - at['streaming.stopped']}ms after streaming.stopped`);
  assert.ok(h.values.has('reattached'));
});

// The webhook may never come (it is delivered once, and the instance waiting for it can be reset):
// the start goes out anyway, since a call left with no stream fails for certain.
test('a stop whose streaming.stopped never comes still has the stream started again', async (t) => {
  const h = harness(t);
  const db = h.session.env.DB;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'in_progress', 0, ?)`).bind(Date.now()).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  const telnyx: { action: string; at: number }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    telnyx.push({ action: new URL(String(input)).pathname.replace('/v2/calls/v3%3Acontrol/actions/', ''), at: Date.now() });
    return new Response('{}', { status: 200 });
  });
  await h.frames(3_000);
  await h.quiet(8_000);
  const recovering = h.session.alarm();
  for (let i = 0; i < 100 && telnyx.length < 2; i++) {
    t.mock.timers.tick(100);
    await flush();
  }
  await recovering;
  assert.deepEqual(telnyx.map((r) => r.action), ['streaming_stop', 'streaming_start']);
  const waited = telnyx[1].at - telnyx[0].at;
  assert.ok(waited >= 1_000 && waited <= 5_000, `started ${waited}ms after the stop`);
  const row = await db.prepare(`SELECT status FROM calls WHERE id = 'dead_stream_test'`).first();
  assert.equal(row.status, 'in_progress');
});

// Staging (call_bdhamo4dpxw804qk, Dec 9, npm run staging:reset-test -- --keep-resetting 15): Telnyx
// reported the stream failed while the session kept being reset, and the heartbeat's reattach 17s
// later, on a fresh instance, had its stop taken with no streaming.stopped after it, there being no
// stream left. The start right behind the stop brought the audio back.
test('a stream Telnyx reported failed is started again right behind the stop', async (t) => {
  const h = harness(t, { attached: false });
  const db = h.session.env.DB;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'in_progress', 0, ?)`).bind(Date.now()).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  await h.session.ctx.storage.put('setup', h.session.setup);
  const telnyx: string[] = [];
  let reset = true;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const action = new URL(String(input)).pathname.replace('/v2/calls/v3%3Acontrol/actions/', '');
    telnyx.push(action);
    // The instance asking is reset before it can ask for the stream.
    if (action === 'streaming_stop' && reset) return new Promise<Response>(() => {});
    return new Response('{}', { status: 200 });
  });
  void h.session.fetch(new Request('https://session/stream-failed', { method: 'POST' }));
  await flush();
  assert.deepEqual(telnyx, ['streaming_stop']);

  reset = false;
  const { VoiceSession } = await import('../src/server/voice/session');
  const next = new VoiceSession(h.session.ctx, h.session.env) as any;
  t.mock.timers.tick(17_000);
  await next.alarm();
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming_stop', 'streaming_start'], 'no wait for a streaming.stopped that never comes');
});

// Gustavo (call_3tai2urataie5tve, 2026-11-18): the call rang out and its stream closed with it, and
// the heartbeat ran 1.2s after Telnyx's hang-up, before the hang-up had reached the call's row.
// Telnyx refused the stop and then the start as "no longer active", and the log read "reattach failed".
test('a stream that closed because the call ended is not started again', async (t) => {
  const h = harness(t);
  const db = h.session.env.DB;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'in_progress', 0, ?)`).bind(Date.now()).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  const telnyx: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    telnyx.push(new URL(String(input)).pathname);
    return new Response(JSON.stringify({ errors: [{ detail: "This call is no longer active and can't receive commands." }] }), { status: 422 });
  });
  await h.frames(3_000);
  await h.quiet(8_000);
  await h.session.alarm();
  assert.deepEqual(telnyx, ['/v2/calls/v3%3Acontrol/actions/streaming_stop']);
  assert.ok(h.values.get('alarm'), 'the next heartbeat still looks at the call');
});

// A Texas Comptroller hold (call_9qtfn22yaz3w2uat, Dec 16): the stream stopped answering 2.5 minutes
// in and was given up, and Telnyx reconnected it on its own about a second later, while the
// heartbeat's reattach was still looking at the call. The reattach stopped the call's streams anyway,
// Telnyx sent that stop down the stream it had just reconnected, and the session took the stop for a
// hang-up and ended the call.
test('a stream that reconnects on its own while the heartbeat looks at the call is kept, not stopped', async (t) => {
  const h = harness(t);
  const db = h.session.env.DB;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'in_progress', 0, ?)`).bind(Date.now()).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  const telnyx: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    telnyx.push(new URL(String(input)).pathname.replace('/v2/calls/v3%3Acontrol/actions/', ''));
    return new Response('{}', { status: 200 });
  });
  await h.frames(3_000);
  await h.quiet(8_000);
  assert.equal(h.session.phone, null);
  // Telnyx's reconnect lands while the reattach records the call's audio lost.
  const back = new Socket();
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    if (sql.includes('audio_lost_at = ?') && !h.session.phone) {
      h.session.attachPhone(back);
      back.message({ event: 'media', media: { payload: PCMU_SILENCE } });
    }
    return prepare(sql);
  };
  await ticking(t, h.session.alarm());
  assert.deepEqual(telnyx, [], 'the reconnected stream is not stopped');
  assert.equal(h.session.phone, back);
  assert.equal(h.session.ended, false);
  assert.equal(h.values.has('orphanSince'), false);
  assert.ok(h.values.get('alarm'), 'the heartbeat keeps watching the call');
  // Its next frame marks the audio back, over the loss the reattach recorded after the first.
  back.message({ event: 'media', media: { payload: PCMU_SILENCE } });
  await flush();
  const row = await db.prepare(`SELECT status, audio_lost_at FROM calls WHERE id = 'dead_stream_test'`).first();
  assert.equal(row.status, 'in_progress');
  assert.equal(row.audio_lost_at, null, 'not billed as a call that lost its audio');
});

test("a reattach's own stop coming down a stream that reconnected meanwhile is not taken for a hang-up", async (t) => {
  const h = harness(t);
  const db = h.session.env.DB;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'in_progress', 0, ?)`).bind(Date.now()).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  const shutdown = t.mock.method(h.session, 'shutdown', async () => {});
  const telnyx: string[] = [];
  const back = new Socket();
  const fresh = new Socket();
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const action = new URL(String(input)).pathname.replace('/v2/calls/v3%3Acontrol/actions/', '');
    telnyx.push(action);
    if (action === 'streaming_stop') {
      // Telnyx's own reconnect lands while the stop is on its way, and the stop comes down it.
      h.session.attachPhone(back);
      back.message({ event: 'stop' });
      setTimeout(() => void h.session.fetch(new Request('https://session/stream-stopped', { method: 'POST' })), STOPPED_AFTER_MS);
    }
    if (action === 'streaming_start') setTimeout(() => h.session.attachPhone(fresh), 100);
    return new Response('{}', { status: 200 });
  });
  await h.frames(3_000);
  await h.quiet(8_000);
  await ticking(t, h.session.alarm());
  await ticking(t, new Promise((r) => setTimeout(r, 200)));
  assert.equal(shutdown.mock.callCount(), 0, 'the call is not hung up');
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming_start'], 'the reattach carries on to its new stream');
  assert.equal(h.session.phone, fresh);
  const row = await db.prepare(`SELECT status FROM calls WHERE id = 'dead_stream_test'`).first();
  assert.equal(row.status, 'in_progress');
});

test('a stop from Telnyx with no reattach under way still ends the call', async (t) => {
  const h = harness(t);
  const shutdown = t.mock.method(h.session, 'shutdown', async () => {});
  await h.frames(1_000);
  h.phone.message({ event: 'stop' });
  await flush();
  assert.equal(shutdown.mock.callCount(), 1);
  assert.equal(shutdown.mock.calls[0].arguments[0], 'the phone audio stream stopped');
});

// The ABC Store (call_9wnkn3unpc0gp1bp, 2026-11-18): the stream died 54ms after it connected, while
// the call rang. Telnyx refused the stop and the start as "has not been answered yet", which spent
// the call's one reattach, and the business answered into 9s of silence before the call failed.
test('a stream lost while the call rings is reattached when it is answered, not before', async (t) => {
  const h = harness(t);
  const db = h.session.env.DB;
  h.session.answered = false;
  h.session.answeredAt = 0;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'dialing', 0)`).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  let pickedUp = false;
  const telnyx: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    telnyx.push(path.replace('/v2/calls/v3%3Acontrol/actions/', ''));
    if (!pickedUp) return new Response(JSON.stringify({ errors: [{ detail: "This call can't receive streaming_start command because it has not been answered yet." }] }), { status: 422 });
    if (path.endsWith('/streaming_stop')) reportStopped(h.session);
    return new Response('{}', { status: 200 });
  });
  h.phone.close();
  await flush();
  assert.equal(h.session.phone, null);
  await h.session.alarm();
  assert.deepEqual(telnyx, [], 'nothing is asked of Telnyx while it rings');
  assert.ok(h.values.get('alarm'), 'the heartbeat keeps watching the ringing call');

  t.mock.timers.tick(8_000);
  pickedUp = true;
  await db.prepare(`UPDATE calls SET status = 'in_progress', answered_at = ? WHERE id = 'dead_stream_test'`).bind(Date.now()).run();
  await ticking(t, h.session.fetch(new Request('https://session/answered', { method: 'POST' })));
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming_start'], 'pickup reattaches the stream at once');

  // One reattach per loss, and the call gets its full wait for the stream from the reattach.
  await h.session.alarm();
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming_start']);
  const row = await db.prepare(`SELECT status FROM calls WHERE id = 'dead_stream_test'`).first();
  assert.equal(row.status, 'in_progress');
  // A stream that never comes back still ends the call, unbilled.
  t.mock.timers.tick(15_000);
  await h.session.alarm();
  const after = await db.prepare(`SELECT status, cost_cents FROM calls WHERE id = 'dead_stream_test'`).first();
  assert.equal(after.status, 'failed');
  assert.equal(after.cost_cents, 0);
});

// Century Center Garage (call_phs50yanv5i0fy3s, 2026-11-19): Telnyx's stream never connected
// (streaming.failed "connection_failed" 3s into dialing), so nothing reached the session to mark the
// audio lost. Pickup reattached nothing, and the business hung up on 8s of silence.
test('a stream that never connected is reattached when the call is answered', async (t) => {
  const h = harness(t, { attached: false });
  const db = h.session.env.DB;
  h.session.answered = false;
  h.session.answeredAt = 0;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'dialing', 0)`).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  const telnyx: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    telnyx.push(new URL(String(input)).pathname.replace('/v2/calls/v3%3Acontrol/actions/', ''));
    return new Response('{}', { status: 200 });
  });
  await h.session.fetch(new Request('https://session/stream-failed', { method: 'POST' }));
  assert.deepEqual(telnyx, [], 'nothing is asked of Telnyx while it rings');
  assert.ok(h.values.has('orphanSince'), 'the call is known to have no stream');

  t.mock.timers.tick(9_000);
  await db.prepare(`UPDATE calls SET status = 'in_progress', answered_at = ? WHERE id = 'dead_stream_test'`).bind(Date.now()).run();
  await h.session.fetch(new Request('https://session/answered', { method: 'POST' }));
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming_start'], 'pickup starts the stream again');

  // As acceptStream takes the reattached stream.
  h.session.attachPhone(h.phone);
  await h.session.streamAttached(h.phone);
  assert.equal(h.session.phone, h.phone);
  assert.equal(h.values.has('orphanSince'), false, 'the stream is back');
});

// Mission Plaza Apartments (call_otkulez0v3d533k0, 2026-11-16): answered 2s in, its stream failed to
// connect 3s after that, and the call failed at 10s with no audio from the phone.
test('a stream that fails to connect after pickup is reattached at once', async (t) => {
  const h = harness(t, { attached: false });
  const db = h.session.env.DB;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'in_progress', 0, ?)`).bind(Date.now()).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  const telnyx: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    telnyx.push(new URL(String(input)).pathname.replace('/v2/calls/v3%3Acontrol/actions/', ''));
    return new Response('{}', { status: 200 });
  });
  await h.session.fetch(new Request('https://session/stream-failed', { method: 'POST' }));
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming_start']);
  // Once per loss: a second failure report waits out the reattach instead of starting another.
  await h.session.fetch(new Request('https://session/stream-failed', { method: 'POST' }));
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming_start']);
});

test("a failed stream's report changes nothing while another stream carries the call", async (t) => {
  const h = harness(t);
  await h.frames(1_000);
  const telnyx: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    telnyx.push(new URL(String(input)).pathname);
    return new Response('{}', { status: 200 });
  });
  await h.session.fetch(new Request('https://session/stream-failed', { method: 'POST' }));
  assert.deepEqual(telnyx, []);
  assert.equal(h.session.phone, h.phone);
  assert.equal(h.values.has('orphanSince'), false);
});

// Brady's AT&T call (call_m6wmc7qnh26u51v7) and a WEX call (call_ohvdr5sboeplfb14), Dec 4: each
// session was reset 17 and 27 minutes into a hold for running over its CPU limit, with nothing in
// the log on what it was doing, and the stream reattached after the reset brought no audio. Each
// stretch of a call is now logged as counts (tally.ts), so both show.
const tallies = (t: TestContext) => {
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => { if (line.includes('tally over')) lines.push(line); });
  return lines;
};

test('each ten seconds of a call is logged as counts of what came and went, never the audio', async (t) => {
  const lines = tallies(t);
  const h = harness(t);
  await h.frames(10_100);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /^call dead_stream_test: tally over 10\.0s, timers up to \d+ms late: phone media 50\d \([\d.]+KB\), to live session\.input_audio\.append 50\d \([\d.]+KB\), phone check 10/);
  assert.match(lines[0], /; transcript 0 lines \(\+\d+ms after answer\)$/);
  assert.ok(!lines[0].includes(PCMU_SILENCE.slice(0, 16)), 'no audio in the log');
});

test('a reattached stream that brings no audio shows in the tally', async (t) => {
  const lines = tallies(t);
  const h = harness(t);
  await h.frames(10_100);
  const again = new Socket();
  h.session.attachPhone(again);
  again.message({ event: 'connected' });
  again.message({ event: 'start', start: {} });
  // It answers every mark, so it is kept as the phone, but no media comes.
  for (let at = 0; at < 20_000; at += 100) {
    t.mock.timers.tick(100);
    await flush();
    for (const m of again.sent.splice(0)) if (m.event === 'mark') again.message({ event: 'mark', mark: { name: m.mark.name } });
  }
  assert.equal(h.session.phone, again);
  assert.equal(lines.length, 3, lines.join('\n'));
  assert.match(lines[1], /phone connected 1 .*phone start 1 /);
  // A whole stretch on the new stream: it is checked on and answers, and no audio comes.
  assert.match(lines[2], /phone check 10, to phone mark \d+ \(\d+B\), phone mark \d+ \(\d+B\); transcript/);
  assert.doesNotMatch(lines[2], /media|input_audio/);
});

// Seen on staging (npm run staging:reset-test -- --keep-resetting 15): Telnyx gave up on the stream
// while the session kept being reset, and the reset that landed between the reattach's stop and its
// start left "reattached" recorded with no stream asked for. The next instance waited out the 15s and
// failed the call ("lost the call audio and could not reconnect it"). A session overloaded enough to
// turn away Telnyx's own reconnects (Dec 4) is one Cloudflare resets.
test('a reset between the reattach asking Telnyx to stop the stream and to start it again still reattaches it', async (t) => {
  const h = harness(t);
  const db = h.session.env.DB;
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at) VALUES ('dead_stream_test', 'acct_alice', '+14155550100', 'Test store', 'Ask', '{}', 'in_progress', 0, ?)`).bind(Date.now()).run();
  Object.assign(h.session.setup, { controlId: 'v3:control', streamUrl: 'wss://voice.call4.me/voice/stream/dead_stream_test/token' });
  await h.session.ctx.storage.put('setup', h.session.setup);
  const telnyx: string[] = [];
  let reset = true;
  let live = h.session;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const action = new URL(String(input)).pathname.replace('/v2/calls/v3%3Acontrol/actions/', '');
    telnyx.push(action);
    if (action === 'streaming_stop') reportStopped(live);
    // The instance asking is reset before Telnyx's answer reaches it: the start never comes back.
    if (action === 'streaming_start' && reset) return new Promise<Response>(() => {});
    return new Response('{}', { status: 200 });
  });
  await h.frames(3_000);
  h.phone.close();
  await flush();
  void h.session.alarm();
  for (let i = 0; i < 50 && telnyx.length < 2; i++) {
    await flush();
    t.mock.timers.tick(10);
  }
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming_start']);

  // The instance after the reset: the same storage, nothing in memory.
  reset = false;
  const { VoiceSession } = await import('../src/server/voice/session');
  const next = new VoiceSession(h.session.ctx, h.session.env) as any;
  live = next;
  t.mock.timers.tick(1_000);
  await ticking(t, next.alarm());
  assert.deepEqual(telnyx, ['streaming_stop', 'streaming_start', 'streaming_stop', 'streaming_start'], 'the next instance asks again');
  const row = await db.prepare(`SELECT status FROM calls WHERE id = 'dead_stream_test'`).first();
  assert.equal(row.status, 'in_progress');
  // Once Telnyx took the start, the call waits for the stream rather than asking again.
  await next.alarm();
  assert.equal(telnyx.length, 4);
});

test('the tally tells frames with sound in them from the silence Telnyx sends all along', async (t) => {
  const lines = tallies(t);
  const h = harness(t);
  // µ-law 0xFF is silence; 0x00 is as loud as it gets.
  const loud = Buffer.alloc(160, 0x00).toString('base64');
  for (let at = 0; at < 10_100; at += 20) {
    h.phone.message({ event: 'media', media: { payload: at < 2_000 ? loud : PCMU_SILENCE } });
    t.mock.timers.tick(20);
    await flush();
  }
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /phone audible 100\b/);
});

test("a line whose audio comes in a format the caller can't hear fails the call instead of feeding the voice model noise", async (t) => {
  // Samitivej Hospital, Bangkok (call_spjnxpajgvylj78l and call_ua8k5moqux0w8nna, Dec 16): the
  // carrier answered with G.729 only, Telnyx could not transcode it, and the stream passed G.729
  // through under the PCMU label, its start frame saying PCMU all the same (Telnyx ticket 1048648).
  // Read as PCMU it was noise: not a word was transcribed, the noise counted as hold music, and the
  // agent who picked up and said hello twice got silence until he hung up.
  const h = harness(t);
  const failed: string[] = [];
  t.mock.method(h.session, 'fail', async (error: string) => void failed.push(error));
  h.phone.message({ event: 'start', stream_id: 's1', start: { media_format: { encoding: 'PCMU', sample_rate: 8000, channels: 1 } } });
  h.session.live.sent.splice(0);
  await h.frames(1_000, undefined, G729_FRAME);
  assert.equal(failed.length, 1);
  assert.match(failed[0], /20 bytes/);
  const appended = h.session.live.sent.filter((m: any) => m.type === 'session.input_audio.append').length;
  assert.ok(appended < 25, `${appended} frames reached the voice model`);
});

test('a line streaming PCMU reaches the voice model as always, a short frame or two included', async (t) => {
  const h = harness(t);
  const failed: string[] = [];
  t.mock.method(h.session, 'fail', async (error: string) => void failed.push(error));
  h.session.live.sent.splice(0);
  await h.frames(20, undefined, G729_FRAME);
  await h.frames(1_000);
  await h.frames(1_000, undefined, G729_FRAME);
  assert.deepEqual(failed, []);
  assert.equal(h.session.live.sent.filter((m: any) => m.type === 'session.input_audio.append').length, 101);
});
