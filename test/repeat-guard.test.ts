import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { heardTwice, RepeatGuard } from '../src/server/voice/repeat-guard';

/** Our caller's transcript, piece by piece, and the lines the guard finds said a second time. */
const said = (guard: RepeatGuard, ...deltas: string[]) => deltas.flatMap((d) => guard.caller(d) ?? []);

// call_7aiv326ixq6ag3f5 (Dec 2, 2026), our caller's lines after the message as its transcript has
// them: Taso talking over it split one mid-word ("Οι λεπ" / "τομέρειες").
const TICKET = 'Οι λεπτομέρειες είναι στο Jira RAP-3240.';

test('the task line said a second time is caught once, however the transcript splits it', () => {
  const guard = new RepeatGuard();
  assert.deepEqual(said(guard, 'Σε μία αναζήτηση στο διαδίκτυο δεν βρήκα αναφορές για απεργία, αλλά αυτό δεν επιβεβαιώθηκε.'), []);
  assert.deepEqual(said(guard, TICKET), [], 'said once is fine');
  assert.deepEqual(said(guard, 'Οι λεπ', 'τομέρειες είναι στο Jira RAP-3240.'), [TICKET]);
  // Told once: the third and fourth time are on the caller.
  assert.deepEqual(said(guard, TICKET, TICKET), []);
});

test('a line tagged onto each answer is caught inside a longer sentence, and quoted as it was first said', () => {
  // Staging, call_z9ql5g4gu7qiytz5: "Αυτά είχα να μεταφέρω" ("that's all I had to pass on") after every answer.
  const guard = new RepeatGuard();
  assert.deepEqual(said(guard, 'Εντάξει. Αυτά είχα να μεταφέρω.'), []);
  assert.deepEqual(said(guard, 'Δεν μπορώ να το ανοίξω από εδώ, αλλά αυτά είχα να μεταφέρω.'), ['Αυτά είχα να μεταφέρω.']);
});

test('short lines come back as people say them: "sure, no problem", "thank you", a menu word', () => {
  const guard = new RepeatGuard();
  assert.deepEqual(said(guard, 'Sure, no problem.', ' Thank you so much.', ' Representative.', ' Sure, no problem.', ' Thank you so much.', ' Representative.'), []);
  // The transcriber's notes aren't words said.
  assert.deepEqual(said(guard, '[mouth noise][mouth noise] Mm-hmm.', ' [mouth noise] [mouth noise] Mm-hmm.'), []);
});

test('a sentence is judged once it is finished, and a decimal point does not end one', () => {
  const guard = new RepeatGuard();
  assert.deepEqual(said(guard, 'The fare was 58.5 dollars for both of us.', ' And the case number is on the email.'), []);
  assert.deepEqual(said(guard, ' The fare was 58', '.5 dollars for both'), [], 'still being said');
  assert.deepEqual(said(guard, ' of us. Okay'), ['The fare was 58.5 dollars for both of us.']);
});

test('a number or a spelling read out again is left alone: they may ask for it as often as they like', () => {
  const guard = new RepeatGuard();
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(said(guard, 'Seven seven four, seven two two.', ' Dos, dos, nueve, cero, dos, uno, tres.', ' I F E M E D E B E at gmail dot com.', " That's S-T-E-P-H-A-N-I-E, H-E-Y-E-N-S.", ' It is W A 1 E 2 A F Y 7 S 2 0 2 9 5 7 8.', ' C-H-E-R-I-F at gmail dot com.', ' A as in apple, R as in Romeo, I as in India.'), []);
  }
});

test('different sentences about the same thing are not repeats', () => {
  const guard = new RepeatGuard();
  assert.deepEqual(said(guard, 'Hi, I need to check on a refund for reservation 774722.', ' It was for train 774 on November 19th.', ' The refund was requested on November 19th and again on November 30th.', ' Can you check whether it went through?'), []);
});

test('the note quotes the line, leaves room to say it again when asked or to someone new, and otherwise says they heard it', () => {
  const note = heardTwice(TICKET);
  assert.match(note, /^You've now said "Οι λεπτομέρειες είναι στο Jira RAP-3240\." twice\. If they asked you to say it again, that's fine, and so is saying it to someone new on the line\. Otherwise they heard it/);
  assert.match(note, /Answer what they actually asked, in your own words/);
});

// ---- in the session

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
  await session.fetch(new Request('https://session/setup', { method: 'POST', body: JSON.stringify({ callId: 'repeat_test', redact: [] }) }));
  session.answered = true;
  session.live = new Socket();
  session.phone = new Socket();
  session.flushTimer = 1; // Transcript persistence is tested elsewhere.
  const caller = (delta: string) => session.onLive(JSON.stringify({ type: 'session.output_transcript.delta', delta }));
  const them = (delta: string) => session.onLive(JSON.stringify({ type: 'session.input_transcript.delta', delta }));
  // Quiet context for the caller's next turn, not an instruction that cuts into what it's saying.
  const notes = () => session.live.sent.filter((m: any) => m.type === 'session.thinking.append').map((m: any) => m.content as string);
  const interruptions = () => session.live.sent.filter((m: any) => m.type === 'session.commentary.append');
  return { session, caller, them, notes, interruptions };
}

test('the caller saying the task line again gets a quiet note before its next turn', async (t) => {
  const h = await harness(t);
  await h.caller(TICKET);
  await h.them('Εσύ δεν μπορείς να μου το διαβάσεις, το RAP τριάντα δύο σαράντα;');
  assert.deepEqual(h.notes(), []);
  await h.caller('Οι λεπ');
  await h.them('ράντα');
  await h.caller('τομέρειες είναι στο Jira RAP-3240.');
  assert.deepEqual(h.notes(), [heardTwice(TICKET)]);
  assert.deepEqual(h.interruptions(), []);
});

test('while the user is on the call, nothing is said to the caller', async (t) => {
  const h = await harness(t);
  h.session.personOn = true;
  await h.caller(TICKET);
  await h.caller(TICKET);
  assert.deepEqual(h.notes(), []);
});
