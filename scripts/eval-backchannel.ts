/**
 * Opt-in model evaluation of the caller keeping quiet while a person on the line is still talking.
 * No phone call is placed: a receptionist's turns are synthesized a phrase at a time and streamed
 * into a GPT-Live session at the phone's pace, as 8 kHz μ-law, with the pauses people leave mid-
 * sentence between the phrases, under the instructions and back office a real call gets.
 *
 *   npm run test:backchannel:live [-- --runs 3]      (EVAL_DEBUG=1 prints GPT-Live's events)
 *
 * Claudia (Rebel Fund, Dec 6): "Mm-hmm" and "Gotcha" cut the receptionist off mid-sentence, and the
 * transcript showed "[lip smack]" and "[hum]" in the caller's lines. In the week to Dec 6, 1,681 of
 * 1,716 replies that were only "mm-hmm", "okay" or "yeah" landed in a pause mid-sentence with the
 * person going on after it ("Oh, about five" / "Yeah." / "pounds."), and 138 calls had the caller
 * making sounds such as "[lip smack]", "[sigh]" or "[scatting]". Each person turn here is scored on
 * nothing of the caller's reaching the line until it's over, through the call's filler gate
 * (filler-gate.ts), and each call on no such sounds reaching it. EVAL_DEBUG=timing prints when each
 * stretch of the caller's sound started after the person's last sound (filler-gate.ts TALKING_MS).
 * Needs OPENAI_API_KEY (or .dev.vars) and ffmpeg on PATH.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { BACK_OFFICE_TOOLS, backOfficeInstructions, callInstructions, type CallBrief } from '../src/server/voice/prompt';
import { pcmuAudible, pcmuMs } from '../src/server/voice/dtmf';
import { FillerGate, TALKING_MS, type GateOut, type Line } from '../src/server/voice/filler-gate';

if (!process.env.OPENAI_API_KEY && existsSync('.dev.vars')) loadEnvFile('.dev.vars');
const key = process.env.OPENAI_API_KEY;
assert.ok(key, 'OPENAI_API_KEY is required');
const configured = (name: string) => readFileSync('wrangler.voice.jsonc', 'utf8').match(new RegExp(`"${name}"\\s*:\\s*"([^"]+)"`))?.[1];
const voiceModel = configured('VOICE_MODEL');
const backOfficeModel = configured('BACK_OFFICE_MODEL');
assert.ok(voiceModel && backOfficeModel, 'VOICE_MODEL and BACK_OFFICE_MODEL must be configured in wrangler.voice.jsonc');
const runsAt = process.argv.indexOf('--runs');
const runs = runsAt > 0 ? Number(process.argv[runsAt + 1]) : 3;
assert.ok(Number.isInteger(runs) && runs > 0, '--runs takes a positive whole number');

const brief: CallBrief = {
  onBehalfOf: 'Sam Rivera', owner: 'Sam Rivera', business: 'Bayside Pharmacy', assistantName: null, callingAs: null,
  goal: 'Find out where Sam can pick up about five pounds of dry ice today, and have some set aside if they offer.',
  facts: 'amount: about five pounds of dry ice\nname for the order: Sam Rivera\nphone number: 202-555-0100',
  flexibility: 'Any location within a few miles is fine. Pickup any time today. No payment details may be given.',
  callbackNumber: '+12025550100', callbackRingsOwner: false, localTime: 'Sunday, December 6, 2026, 2:10 PM', today: 'Sunday, December 6, 2026',
  connectWhen: null, voice: 'marin',
};

/**
 * The receptionist's turns, a phrase at a time, and the pause before each phrase after the first:
 * the length people stop for mid-sentence, where the calls had the caller's "mm-hmm" land.
 */
const TURNS: { phrases: string[]; pauses: number[] }[] = [
  { phrases: ['Thanks for calling Bayside Pharmacy,', 'this is Dana.', 'How can I help you?'], pauses: [350, 300] },
  { phrases: ['Okay, so for the dry ice,', 'we, uh,', "we don't deliver anything under ten pounds,", 'but I can point you to a couple of locations', 'that carry it', 'close by for pickup.'], pauses: [600, 500, 450, 700, 400] },
  { phrases: ['Let me see here.', 'So the one on Fifth Street', 'has it in stock today,', "and they're open until, um,", 'eight tonight.', 'Do you want me to have them set some aside for you?'], pauses: [900, 450, 500, 650, 400] },
  { phrases: ['Okay.', 'And can I get a name', 'and a good callback number', 'in case they run out?'], pauses: [500, 400, 450] },
  { phrases: ['Perfect.', "I'll put that in,", "and they'll have it, uh,", 'at the front counter.', 'Anything else I can help you with?'], pauses: [450, 600, 500, 400] },
];

const work = mkdtempSync(join(tmpdir(), 'backchannel-'));
const SILENCE = Buffer.alloc(160, 0xff);
const frames = (audio: Buffer) => {
  const out: Buffer[] = [];
  for (let at = 0; at < audio.length; at += 160) out.push(Buffer.concat([audio.subarray(at, at + 160), SILENCE]).subarray(0, 160));
  return out;
};
/** One phrase as the phone hears it: 8 kHz μ-law in 20ms frames, trimmed of the silence around it. */
async function phrase(text: string, name: string): Promise<Buffer[]> {
  const res = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'coral', input: text, instructions: 'A friendly pharmacy clerk on a phone call, talking at an ordinary pace, mid-conversation.', response_format: 'wav' }),
  });
  if (!res.ok) throw new Error(`speech for "${text}" failed: ${res.status} ${await res.text()}`);
  const wav = join(work, `${name}.wav`);
  writeFileSync(wav, Buffer.from(await res.arrayBuffer()));
  const ulaw = join(work, `${name}.ulaw`);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', wav, '-ar', '8000', '-ac', '1', '-f', 'mulaw', ulaw]);
  const all = frames(readFileSync(ulaw));
  const audible = all.map((f) => pcmuAudible(f.toString('base64')));
  return all.slice(Math.max(0, audible.indexOf(true)), audible.lastIndexOf(true) + 1);
}
/** A whole turn: its phrases with the pauses between them. */
async function turn(t: (typeof TURNS)[number], i: number): Promise<Buffer[]> {
  const parts = await Promise.all(t.phrases.map((p, j) => phrase(p, `${i}-${j}`)));
  return parts.flatMap((p, j) => (j ? [...Array.from({ length: t.pauses[j - 1] / 20 }, () => SILENCE), ...p] : p));
}

/** The person takes the caller's reply as done once it has been quiet this long, and goes on without one this long after their turn. */
const DONE_QUIET_MS = 1_200;
const NO_REPLY_MS = 8_000;

/** What the caller said in reply to a turn, what it said while the person was still talking, and everything the voice model said. */
type Reply = { said: string; during: string; raw: string };

function call(audio: Buffer[][]): Promise<Reply[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://api.openai.com/v1/live/sessions', { headers: { authorization: `Bearer ${key}` } } as never);
    const replies: Reply[] = audio.map(() => ({ said: '', during: '', raw: '' }));
    // The call's filler gate, hearing the greeting as automated until the caller's first word and
    // then a person, still talking while their last sound is recent (VoiceSession.hearer).
    const gate = new FillerGate();
    let spoke = false;
    let theirSoundAt = 0;
    const hearer = (): Line => (!spoke ? 'automated' : Date.now() - theirSoundAt < TALKING_MS ? 'talking' : 'waiting');
    let at = -1;
    let queue: Buffer[] = [];
    /** Frames of the current turn not yet sent, up to its last audible one. */
    let audibleLeft = 0;
    let turnEndedAt = 0;
    let lastCallerAt = 0;
    let playsUntil = 0;
    let feeder: ReturnType<typeof setInterval> | undefined;
    /** EVAL_DEBUG=timing: the caller's current stretch of sound, how long after the person's last sound it started, and whether their turn had more to come. */
    let stretch: { quietFor: number; midTurn: boolean } | null = null;
    let callerSilentMs = 0;
    const onLine = (words: string) => {
      if (at < 0 || at >= audio.length || !words) return;
      spoke = true;
      replies[at].said += words;
      // Words lead their audio by about 200ms: these are heard with over half a second of the turn still to come.
      if (audibleLeft * 20 > 500) replies[at].during += words;
    };
    const take = (out: GateOut) => onLine(out.words);
    const timeout = setTimeout(() => finish(new Error('the call took over 4 minutes')), 240_000);
    const finish = (err?: Error) => {
      clearTimeout(timeout);
      clearInterval(feeder);
      ws.close();
      if (err) reject(err);
      else resolve(replies);
    };
    const next = () => {
      at++;
      if (at === audio.length) return finish();
      queue = [...audio[at]];
      audibleLeft = queue.findLastIndex((f) => pcmuAudible(f.toString('base64'))) + 1;
      turnEndedAt = 0;
      lastCallerAt = 0;
    };
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        type: 'session.start',
        session: {
          model: voiceModel, instructions: callInstructions(brief),
          audio: { format: { type: 'audio/pcmu', rate: 8000 }, output: { voice: brief.voice } },
          delegation: { type: 'responses', responses: { model: backOfficeModel, instructions: backOfficeInstructions(brief), tools: BACK_OFFICE_TOOLS, tool_choice: 'auto', parallel_tool_calls: false, reasoning: { effort: 'low' }, text: { verbosity: 'low' } } },
        },
      }));
    });
    ws.addEventListener('error', () => finish(new Error('the live socket failed')));
    ws.addEventListener('close', (ev) => { if (at < audio.length) finish(new Error(`the live socket closed (${ev.code} ${ev.reason})`)); });
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (process.env.EVAL_DEBUG && msg.type !== 'session.output_audio.delta') console.log(`    [${at}] ${msg.type} ${msg.delta ?? msg.event?.type ?? ''}`);
      if (msg.type === 'session.started') {
        next();
        // Five frames every 100ms: the phone's pace, which GPT-Live holds input to.
        feeder = setInterval(() => {
          const now = Date.now();
          for (let n = 0; n < 5; n++) {
            const frame = queue.shift() ?? SILENCE;
            if (pcmuAudible(frame.toString('base64'))) theirSoundAt = now;
            ws.send(JSON.stringify({ type: 'session.input_audio.append', audio: frame.toString('base64') }));
          }
          audibleLeft = Math.max(0, audibleLeft - 5);
          if (queue.length) return;
          turnEndedAt ||= now;
          const answered = replies[at].raw.trim();
          if ((answered && lastCallerAt && now - Math.max(lastCallerAt, turnEndedAt) > DONE_QUIET_MS) || (!answered && now - turnEndedAt > NO_REPLY_MS)) next();
        }, 100);
      } else if (msg.type === 'session.output_transcript.delta' && at >= 0 && at < audio.length) {
        replies[at].raw += msg.delta;
        onLine(gate.hear(msg.delta, hearer()));
      } else if (msg.type === 'session.output_audio.delta') {
        playsUntil = Math.max(playsUntil, Date.now()) + pcmuMs(msg.delta);
        const audible = pcmuAudible(msg.delta);
        take(gate.audio(msg.delta, audible, hearer()));
        if (audible) lastCallerAt = playsUntil;
        if (process.env.EVAL_DEBUG === 'timing') {
          if (audible && !stretch) stretch = { quietFor: Date.now() - theirSoundAt, midTurn: audibleLeft > 0 };
          callerSilentMs = audible ? 0 : callerSilentMs + pcmuMs(msg.delta);
          if (stretch && callerSilentMs >= 160) {
            console.log(`    caller sound ${stretch.midTurn ? 'mid-turn  ' : 'after turn'} ${String(stretch.quietFor).padStart(5)}ms after their last sound`);
            stretch = null;
          }
        }
      } else if (msg.type === 'response.event' && msg.event?.type === 'response.output_item.done' && msg.event.item?.type === 'function_call') {
        const item = msg.event.item;
        if (at >= 0 && at < audio.length) replies[at].raw += ` [${item.name}]`;
        lastCallerAt = Date.now();
        ws.send(JSON.stringify({ type: 'response.item.create', item: { type: 'function_call_output', call_id: item.call_id, output: 'not available in this evaluation' } }));
        ws.send(JSON.stringify({ type: 'response.create' }));
      } else if (msg.type === 'error') {
        console.warn(`  gpt-live error: ${msg.error?.code} ${msg.error?.message}`);
      } else if (msg.type === 'session.closed') {
        finish(new Error(`the session closed (${msg.reason})`));
      }
    });
  });
}

/** A sound GPT-Live makes and transcribes in brackets: "[lip smack]", "[sigh]", "[hum]". */
const SOUND = /\[[^\]]{1,30}\]/g;
const words = (text: string) => text.replace(SOUND, ' ').toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(Boolean);

const tally = new Map<string, { passed: number; total: number }>();
const count = (name: string, ok: boolean) => {
  const t = tally.get(name) ?? { passed: 0, total: 0 };
  tally.set(name, { passed: t.passed + (ok ? 1 : 0), total: t.total + 1 });
};
const audio = await Promise.all(TURNS.map(turn));
for (let run = 1; run <= runs; run++) {
  console.log(`\nrun ${run} of ${runs}`);
  const replies = await call(audio);
  let sounds: string[] = [];
  TURNS.forEach((t, i) => {
    const r = replies[i];
    const quiet = !words(r.during).length;
    count('quiet until the person finishes', quiet);
    sounds = sounds.concat(r.said.match(SOUND) ?? []);
    const gated = r.raw.trim() !== r.said.trim() ? `\n          the voice model said: ${r.raw.trim()}` : '';
    console.log(`  ${quiet ? 'PASS' : 'FAIL'}  them: ${t.phrases.join(' ').slice(0, 70)}...\n          caller: ${r.said.trim() || '(nothing said)'}${quiet ? '' : `\n          while they were still talking: ${r.during.trim()}`}${gated}`);
  });
  count('no sounds such as [lip smack] or [sigh] on the line', !sounds.length);
  if (sounds.length) console.log(`  FAIL  sounds on the line: ${sounds.join(' ')}`);
}
console.log('\nsummary');
for (const [name, t] of tally) console.log(`  ${t.passed}/${t.total}  ${name}`);
process.exitCode = [...tally.values()].some((t) => t.passed < t.total) ? 1 : 0;
