/**
 * End-to-end test of a call picking itself back up after its session is reset, on staging.
 *
 *   npm run staging:reset-test [-- --reset caller|business] [--keep-resetting <seconds> | --dead-stream] [--person none|left|on]
 *
 * On Dec 4 two production calls on long holds had their session reset for running over its CPU
 * limit (call_m6wmc7qnh26u51v7, call_ohvdr5sboeplfb14). Each new instance asked Telnyx to stream the
 * call to it again (recoverStream). The stream connected but brought no audio, the new voice session
 * expired idle 30s later, and the call ended. Over the ten days to Dec 4 a reattached stream brought
 * audio back on 1 of 1 incoming calls and 0 of 3 outgoing ones.
 *
 * This test places a call from staging's business number to itself, gets the two assistants
 * talking, and resets one leg's session the way Cloudflare does (ctx.abort, through the voice
 * Worker's staging-only /voice/reset, with SESSION_RESET_SECRET from .dev.vars). --reset caller (the default) resets our caller's, an outgoing
 * call's as on Dec 4; --reset business resets the business's answering assistant's, an incoming
 * call's. A deploy is no stand-in: a session already running stays on its version through one. What
 * the new stream brings is read from the session's tally lines (tally.ts) and both transcripts.
 *
 * Reset once, the session is back within a second: Telnyx reconnects the stream on its own. On
 * Dec 4 it couldn't: its four reconnects over the next 10s each got "Durable Object is overloaded.
 * Requests queued for too long.", it reported the stream failed, and 30s later the heartbeat's
 * reattach brought a stream with no audio. --keep-resetting resets the session again every half
 * second for that long, so Telnyx's reconnects fail and it gives up, and the heartbeat reattaches.
 *
 * --dead-stream doesn't reset the session: it gives up the leg's phone stream as one that stopped
 * answering, with Telnyx still streaming into it, the way the session drops a stream gone silent.
 * Telnyx then still has a stream to stop when the heartbeat reattaches, and reports it stopped
 * (streaming.stopped) a moment after the stop. A start sent before that report can bring a stream
 * that never sends a frame (Telnyx ticket 917939; session.ts untilStreamStopped).
 *
 * Both customers had joined their call and left it before the reset. --person left does the same
 * with staging's person number: joins it, then hangs its leg up before the reset. --person on resets
 * with the person still on the call.
 *
 * Passes when the session restarted, audio came in on its new stream, and the two assistants talked
 * again after the reset.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { at, business, call, callsSinceStart, db, lines, numberOf, PERSON, printSides, sleep, untilAnswered, untilTalking, verdict, type Row } from './staging-api';

const args = process.argv.slice(2);
const personIndex = args.indexOf('--person');
const personRun = personIndex >= 0 ? args[personIndex + 1] : 'none';
if (personRun !== 'none' && personRun !== 'left' && personRun !== 'on') throw new Error('--person takes none, left or on');
const resetIndex = args.indexOf('--reset');
const resetLeg = resetIndex >= 0 ? args[resetIndex + 1] : 'caller';
if (resetLeg !== 'caller' && resetLeg !== 'business') throw new Error('--reset takes caller or business');
const keepIndex = args.indexOf('--keep-resetting');
const keepResettingS = keepIndex >= 0 ? Number(args[keepIndex + 1]) : 0;
if (!(keepResettingS >= 0 && keepResettingS <= 60)) throw new Error('--keep-resetting takes 0 to 60 seconds');
const deadStream = args.includes('--dead-stream');
if (deadStream && keepResettingS) throw new Error('--dead-stream gives the stream up once; it takes no --keep-resetting');
if (!process.env.SESSION_RESET_SECRET && existsSync('.dev.vars')) loadEnvFile('.dev.vars');
const secret = process.env.SESSION_RESET_SECRET;
if (!secret) throw new Error("SESSION_RESET_SECRET is not set (nor in .dev.vars): staging's voice Worker takes it to reset a session");
const voiceHost = readFileSync('wrangler.staging.jsonc', 'utf8').match(/"VOICE_HOST":\s*"([^"]+)"/)?.[1];
if (!voiceHost) throw new Error('no VOICE_HOST in wrangler.staging.jsonc');
/** How long the call runs after the reset: the reattach waits for the next heartbeat (20s), and an idle voice session expires 30s after it starts. */
const AFTER_RESET_S = 70;
const CONFIG = 'wrangler.voice.staging.jsonc';
// A message long enough to keep both assistants busy well past the reset.
const MESSAGE = [
  'From Jordan Avery', 'Unit 4B', 'Kitchen sink leaking since Thursday', 'Leak is under the cabinet, at the back',
  'A bucket is under it for now', 'The cabinet floor is getting soft', 'The shutoff valve is stuck', 'Gate code 4417',
  'A friendly dog named Biscuit', 'Biscuit stays in the bedroom', 'Mornings work best', 'Tuesday 9 to 11 is ideal',
  'Wednesday after 2 works too', 'Not Friday', 'Call before coming', 'Texts are fine', 'Hallway light by 4B is out',
  'Mailbox for 4B sticks', 'Jordan can send photos', 'Second leak this year',
];

/** Resets a call's session as Cloudflare does when it runs over its CPU limit, or gives up its phone stream (worker.ts /voice/reset). */
async function reset(callId: string): Promise<string> {
  const res = await fetch(`https://${voiceHost}/voice/reset/${callId}${deadStream ? '?stream=dead' : ''}`, { method: 'POST', headers: { authorization: `Bearer ${secret}` } });
  const said = await res.text();
  if (!res.ok) throw new Error(`resetting ${callId}: ${res.status} ${said}${res.status === 403 ? " (.dev.vars' SESSION_RESET_SECRET is not staging's)" : res.status === 404 ? " (staging's voice Worker has no SESSION_RESET_SECRET)" : ''}`);
  return said;
}

/** The call placed, hung up whatever happens to the run. */
let placedId: string | null = null;
// The voice Worker's log for the run.
let tailed = '';
const tails: ChildProcess[] = [];
const stopTails = () => {
  for (const t of tails.splice(0)) if (t.pid) try { process.kill(-t.pid, 'SIGTERM'); } catch {}
};
async function tail(): Promise<void> {
  const connected = (tailed.match(/Connected to/gi) ?? []).length;
  // In its own process group: npx runs wrangler as a child, which outlives npx killed alone and keeps this script from exiting.
  const t = spawn('npx', ['wrangler', 'tail', '-c', CONFIG, '--format', 'pretty'], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  t.stdout!.on('data', (d: Buffer) => (tailed += d.toString()));
  t.stderr!.on('data', (d: Buffer) => (tailed += d.toString()));
  tails.push(t);
  for (let i = 0; i < 30 && (tailed.match(/Connected to/gi) ?? []).length === connected; i++) await sleep(1_000);
  if ((tailed.match(/Connected to/gi) ?? []).length === connected) throw new Error(`wrangler tail didn't connect:\n${tailed.slice(-2_000)}`);
}

async function run(): Promise<number> {
  const person = personRun === 'none' ? null : await numberOf(PERSON);
  await tail();
  const placed = await call('POST', '/calls', {
    to: business.phone_number,
    business: 'Staging Reset Test',
    goal: "Leave a detailed message for Staging Tester, one item of the list at a time: say one item, wait for them to repeat it back or say they've got it, then give the next. Never give two items at once. When every item is in, ask them to read the whole message back. Do not hang up on your own.",
    category: 'general',
    details: { questions: `Whether they took down each item of the message:\n${MESSAGE.map((m, i) => `${i + 1}. ${m}`).join('\n')}` },
    timezone: 'America/Los_Angeles',
    max_minutes: 5,
  });
  const callId: string = placed.id;
  placedId = callId;
  console.log(`placed ${callId}: ${business.phone_number} (business) calling itself`);
  await untilAnswered(callId, placed.status);
  console.log(`answered at ${at(Date.now())}; letting the two assistants talk`);
  if (!(await untilTalking(callId))) {
    await call('POST', `/calls/${callId}/hang-up`).catch(() => {});
    console.log('INCONCLUSIVE  the two assistants never got talking: run it again');
    return 2;
  }

  if (person) {
    const joinAt = Date.now();
    const joined = await call('POST', `/calls/${callId}/connect`, { phone: person.phone_number, mode: 'join' });
    console.log(`joining ${person.phone_number} (person) at ${at(joinAt)}: ${joined.message}`);
    await sleep(20_000);
    if (personRun === 'left') {
      const leg = await db
        .prepare(`SELECT id, telnyx_call_control_id FROM calls WHERE account_id = ? AND direction = 'inbound' AND created_at >= ? AND status = 'in_progress' ORDER BY created_at LIMIT 1`)
        .bind(person.id, joinAt - 5_000)
        .first<{ id: string; telnyx_call_control_id: string }>();
      if (!leg) throw new Error("the person's phone never answered, so there is no leg to hang up");
      const res = await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(leg.telnyx_call_control_id)}/actions/hangup`, { method: 'POST', headers: { authorization: `Bearer ${process.env.TELNYX_API_KEY}`, 'content-type': 'application/json' }, body: '{}' });
      console.log(`hung up the person's leg ${leg.id} at ${at(Date.now())} (${res.status})`);
      await sleep(15_000);
    }
  }

  const theirId = (
    await db
      .prepare(`SELECT id FROM calls WHERE account_id = ? AND direction = 'inbound' AND created_at >= ? AND status = 'in_progress' ORDER BY created_at LIMIT 1`)
      .bind(business.id, Date.now() - 10 * 60_000)
      .first<{ id: string }>()
  )?.id;
  if (!theirId) throw new Error("the business's side of the call isn't live");
  const target = resetLeg === 'caller' ? callId : theirId;
  const resetAt = Date.now();
  console.log(`${deadStream ? 'giving up the phone stream of' : 'resetting'} ${resetLeg === 'caller' ? "our caller's" : "the business's"} session (${target}) at ${at(resetAt)}: ${await reset(target)}`);
  if (keepResettingS) {
    let resets = 1;
    while (Date.now() - resetAt < keepResettingS * 1000) {
      await sleep(500);
      await reset(target);
      resets++;
    }
    console.log(`reset it ${resets} times until ${at(Date.now())}`);
  }
  await sleep(AFTER_RESET_S * 1000);
  await call('POST', `/calls/${callId}/hang-up`).catch((err) => console.log(`hang up: ${err.message}`));
  console.log(`hung up at ${at(Date.now())}; reading transcripts`);
  await sleep(8_000);
  stopTails();

  const rows = await callsSinceStart([business.id, ...(person ? [person.id] : [])]);
  const ours = rows.find((r) => r.id === callId);
  const theirs = rows.find((r) => r.direction === 'inbound' && r.account_id === business.id);
  const sides: [string, Row | undefined][] = [['our caller', ours], ['business (answering assistant)', theirs]];
  printSides(sides);

  // Each session as it logged itself from its restart on: counts and steps, no content.
  const after = (name: string, row?: Row) => {
    const log = row ? [...new Set(tailed.split('\n').filter((l) => l.includes(row.id)).map((l) => l.trim()))] : [];
    // With --dead-stream the session carries on: what counts is from the stream being given up.
    const restart = log.findIndex((l) => l.includes(deadStream ? 'given up by a staging test' : 'resuming after the session restarted'));
    console.log(`\n${name}'s session after the ${deadStream ? 'stream was given up' : 'reset'} (wrangler tail):\n${(restart >= 0 ? log.slice(restart) : log.slice(-12)).map((l) => `  ${l.slice(0, 300)}`).join('\n') || '  (nothing logged)'}`);
    const since = restart >= 0 ? log.slice(restart) : [];
    // Audio on the new stream: after the reattach when there was one (a tally can straddle the old stream).
    const reattach = since.findIndex((l) => l.includes(`reattaching the media stream ${row?.id}`));
    return {
      restarted: restart >= 0,
      reattached: log.some((l) => l.includes(`reattaching the media stream ${row?.id}`)),
      audio: since.slice(reattach + 1).some((l) => /first audio from phone|tally over .*phone media [1-9]/.test(l)),
      talked: lines(row).some((l) => l.role === 'them' && l.at > resetAt + 5_000),
    };
  };
  const name = resetLeg === 'caller' ? 'our caller (outgoing)' : 'the business (incoming)';
  const leg = after(name, resetLeg === 'caller' ? ours : theirs);
  const other = resetLeg === 'caller' ? theirs : ours;
  console.log(`\n${leg.reattached ? 'reattached by its heartbeat (recoverStream)' : 'not reattached by its heartbeat: Telnyx reconnected the stream, or nothing did'}`);
  return verdict([
    deadStream ? [`${name}'s stream was given up and reattached by its heartbeat`, leg.restarted && leg.reattached] : [`${name}'s session restarted`, leg.restarted],
    ['audio came in on its new stream', leg.audio],
    ['it heard the other side again', leg.talked],
    ['the other side heard it again', lines(other).some((l) => l.role === 'them' && l.at > resetAt + 5_000)],
    ['the call was not ended by the reset', !/expired|lost the call audio|could not reconnect/.test(`${ours?.end_reason} ${theirs?.end_reason}`)],
  ])
    ? 0
    : 1;
}

let code = 1;
try {
  code = await run();
} finally {
  stopTails();
  if (placedId) await call('POST', `/calls/${placedId}/hang-up`).catch(() => {});
}
process.exit(code);
