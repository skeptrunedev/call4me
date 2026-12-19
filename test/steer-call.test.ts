import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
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
const { steerCall } = await import('../src/server/services/call-ops');

class Socket extends EventTarget {
  static OPEN = 1;
  readyState = 1;
  sent: any[] = [];
  send(value: string) { this.sent.push(JSON.parse(value)); }
  close() { this.readyState = 3; }
}
Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true });

/** Alice's call to a hotel, live, its caller working for Tejas. */
async function session() {
  const db = d1();
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at)
    VALUES ('call_hotel', 'acct_alice', '+14155550100', 'Harbor Hotel', 'Book two nights', '{}', 'in_progress', 0, 1)`).run();
  const values = new Map<string, unknown>();
  const storage = { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async () => true };
  const s = new VoiceSession({ storage, waitUntil() {} } as any, { DB: db } as any) as any;
  s.setup = {
    callId: 'call_hotel',
    instructions: 'Book two nights at Harbor Hotel.',
    backOffice: 'You are the back office.',
    voice: 'marin',
    maxSeconds: 1800,
    numbers: [],
    person: { name: 'Tejas', phone: '+14155550111', from: '+14155550122', webhookUrl: 'https://call4.me/webhooks/telnyx' },
  };
  s.transcriptComplete = true;
  const live = new Socket();
  s.live = live;
  s.liveReady = true;
  const steer = async (message: string) => {
    const res: Response = await s.fetch(new Request('https://session/steer', { method: 'POST', body: JSON.stringify({ message }) }));
    return { status: res.status, message: ((await res.json()) as { message: string }).message };
  };
  const appended = () => live.sent.filter((m) => m.type === 'session.instructions.append').map((m) => m.content as string);
  return { s, live, values, steer, appended };
}

test('the user steers a live call without being asked: the caller gets it at once, and it stands for the rest of the call', async (t) => {
  // Outboundy, Dec 19: a reply in a live call's thread was refused unless the caller had asked a
  // question ("Call4Me accepts answers when the caller asks a question"), so a user who thought of
  // something mid-call could only hang up.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await session();
  const sent = await h.steer('Only Friday and Saturday work now, not Thursday. Also ask whether parking is included. Rewards number 88123456.');
  assert.deepEqual(sent, { status: 200, message: 'sent; the caller follows it from now on' });
  const [line] = h.appended();
  assert.match(line, /^Update from Tejas, sent during the call: Only Friday and Saturday work now/);
  assert.match(line, /over anything earlier in your instructions it contradicts/);
  assert.equal(h.live.sent.find((m) => m.type === 'session.instructions.append').delegation_id, null);
  // Kept for any session that takes the call over, back office included, and its numbers checked as the caller reads them.
  const stored = h.values.get('setup') as { instructions: string; backOffice: string; numbers: string[]; steered: number };
  assert.match(stored.instructions, /Book two nights at Harbor Hotel\.\n\nUpdate from Tejas, sent during the call: Only Friday and Saturday/);
  assert.match(stored.backOffice, /Update from Tejas, sent during the call, which the caller follows from now on: Only Friday/);
  assert.ok(stored.numbers.includes('88123456'));
  assert.equal(stored.steered, 1);
  const start = h.s.sessionStart(stored, []).session;
  assert.match(start.instructions, /Update from Tejas, sent during the call: Only Friday/);
  assert.match(start.delegation.responses.instructions, /Update from Tejas/);
  // The transcript shows it, so the user's agent sees it land and the recap knows the plan changed.
  assert.match(h.s.transcript.at(-1).text, /^Tejas sent the caller an update: Only Friday/);
  assert.equal(h.s.transcript.at(-1).role, 'note');
});

test('while the user is on the call themselves, the caller keeps the update for when they hand it back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await session();
  h.s.personOn = true;
  assert.deepEqual(await h.steer('Ask about late checkout once I hand it back.'), { status: 200, message: 'sent; the caller acts on it once Tejas hands the call back' });
  assert.match(h.appended()[0], /Tejas is on the call now, so act on it once they hand the call back to you\.$/);
  // Only the live append says so: a session taking over later follows the update itself.
  assert.doesNotMatch((h.values.get('setup') as { instructions: string }).instructions, /is on the call now/);
});

test('an update reaches nothing once the call has ended or before it is set up, and one call takes at most twenty', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ended = await session();
  ended.s.ended = true;
  assert.deepEqual(await ended.steer('Ask about parking.'), { status: 409, message: 'the call has ended' });
  assert.equal(ended.appended().length, 0);

  const fresh = await session();
  fresh.s.setup = null;
  assert.equal((await fresh.steer('Ask about parking.')).status, 409);
  assert.equal(fresh.live.sent.length, 0);

  const busy = await session();
  for (let i = 0; i < 20; i++) assert.equal((await busy.steer(`Update ${i}.`)).status, 200);
  const refused = await busy.steer('One more.');
  assert.equal(refused.status, 409);
  assert.match(refused.message, /already has 20 updates/);
  assert.equal(busy.appended().length, 20);
});

test('steerCall passes the trimmed update to the live call and refuses an ended one', async () => {
  const db = d1();
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at)
    VALUES ('call_hotel', 'acct_alice', '+14155550100', 'Harbor Hotel', 'Book two nights', '{}', 'in_progress', 0, 1)`).run();
  const bodies: unknown[] = [];
  let reply = Response.json({ message: 'sent; the caller follows it from now on' });
  const env = {
    DB: db,
    VOICE_SESSION: { idFromName: (n: string) => n, get: () => ({ fetch: async (url: string, init?: RequestInit) => (bodies.push([url, JSON.parse(String(init?.body))]), reply) }) },
  } as unknown as Env;
  assert.deepEqual(await steerCall(env, 'acct_alice', 'call_hotel', '  Ask about parking.  '), { call_id: 'call_hotel', message: 'sent; the caller follows it from now on' });
  assert.deepEqual(bodies, [['https://session/steer', { message: 'Ask about parking.' }]]);

  // The session's refusal reaches the user's agent as an error, not as "sent".
  reply = Response.json({ message: 'the call has ended' }, { status: 409 });
  await assert.rejects(steerCall(env, 'acct_alice', 'call_hotel', 'Ask about parking.'), (err: { message: string; status: number }) => err.message === 'the call has ended' && err.status === 409);

  // Another account's call, or one that has ended, never reaches a session.
  await assert.rejects(steerCall(env, 'acct_bob', 'call_hotel', 'Ask about parking.'));
  await db.prepare(`UPDATE calls SET status = 'completed', ended_at = 2 WHERE id = 'call_hotel'`).run();
  await assert.rejects(steerCall(env, 'acct_alice', 'call_hotel', 'Ask about parking.'), /not live/);
  assert.equal(bodies.length, 2);
});
