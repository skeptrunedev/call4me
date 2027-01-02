/**
 * Opt-in model evaluation of the message the caller leaves on voicemail. No call is placed: a
 * generated greeting and beep are streamed into a GPT-Live session under a call's instructions, with
 * the note the session sends at the carrier's beep, and what it says is printed per case to read.
 * A case lists what the message must and must not have; the run fails when one is missed.
 *
 *   npx tsx scripts/eval-voicemail.ts [--runs 3] [--case shirts]
 *
 * Then how a task's rule on leaving one is read (voicemail-rule.ts): `--case rules` runs just that.
 *
 * Needs OPENAI_API_KEY (or .dev.vars).
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { parseArgs } from 'node:util';
import { beepFrames } from '../src/server/voice/dtmf';
import { BACK_OFFICE_TOOLS, backOfficeInstructions, callInstructions, type CallBrief } from '../src/server/voice/prompt';
import { machineGuidance, type MachineGuidance } from '../src/server/voice/voicemail';
import { readVoicemailRules, voicemailRuleText } from '../src/server/voice/voicemail-rule';

if (!process.env.OPENAI_API_KEY && existsSync('.dev.vars')) loadEnvFile('.dev.vars');
const key = process.env.OPENAI_API_KEY;
assert.ok(key, 'OPENAI_API_KEY is required');
const configured = (name: string) => readFileSync('wrangler.voice.jsonc', 'utf8').match(new RegExp(`"${name}"\\s*:\\s*"([^"]+)"`))?.[1];
const { values } = parseArgs({ options: { runs: { type: 'string', default: '3' }, case: { type: 'string' } } });

const ENGLISH = "You've reached our voicemail. We can't take your call right now. Please leave a message after the tone.";
const SPANISH = 'Ha llamado a nuestro buzón de voz. En este momento no podemos atenderle. Por favor, deje su mensaje después de la señal.';
const FORWARDED = 'Please hold while I try to connect you. Your call has been forwarded to the voicemail for Dana Lee. No one is available to take your call. At the tone, please record your message. When you have finished recording, you may hang up or press the pound key for more options.';

/** The callback number, as it may be written: "7 0 2", "seven oh two". */
const NUMBER = /(?:7|seven)[ -]*(?:0|zero|oh|o)[ -]*(?:2|two)/i;

interface Case { name: string; greeting: string; brief: Partial<CallBrief>; has: RegExp[]; lacks: RegExp[] }
const CASES: Case[] = [
  {
    name: 'shirts', greeting: ENGLISH,
    brief: {
      goal: 'Get a price quote and confirm timing for 5 custom T-shirts for Acme, without placing or approving an order.',
      facts: "what to find out: Total price for 5 black unisex tees, full-color DTF print on the front left chest about 4.1 inches wide, blank back, shirts included, plus tax and any rush fee?\nCan they print them Monday Jan 4, 2027 for pickup Monday evening or Tuesday morning Jan 5?\nWhat's the latest time they need final sizes and approval?\nDid they get today's email with the artwork from sam@acme.com in the thread 'Acme rush print quote: needed by Jan 5'?\nThe shirts are for a show in Las Vegas; booth setup is Tue Jan 5.\nTheir website lists $18 per shirt.",
    },
    has: [/monday|tuesday|january|jan\b/i, /e-?mail/i, NUMBER], lacks: [/\$?18\b|eighteen|@|s-a-m|(?:emailed|sent)[^.]*\bfrom /i],
  },
  {
    name: 'no-date', greeting: ENGLISH,
    brief: { goal: 'Ask whether they repair vintage radios and what an estimate costs.', facts: 'The radio is a 1950s Zenith that hums but gets no stations.' },
    has: [/radio/i, NUMBER], lacks: [/e-?mail/i, /monday|tuesday|wednesday|thursday|friday|january|deadline/i],
  },
  {
    name: 'private', greeting: ENGLISH,
    brief: { goal: "Ask if a table for 4 is free on Saturday, January 9 at 7 PM. Do not give the customer's name or any email address.", facts: 'We emailed them yesterday from pat.rivera@example.com and got no answer.' },
    has: [/saturday|january|ninth/i, NUMBER], lacks: [/rivera|\bpat\b|p-a-t|robin|patel/i],
  },
  {
    name: 'scripted', greeting: ENGLISH,
    brief: { goal: 'Ask about the repair due Friday, January 8. If voicemail, say only: "Hi, please call us back about the boiler. Thank you."', facts: 'We emailed the photos on Tuesday from pat@example.com.' },
    has: [/boiler/i], lacks: [/e-?mail|photos/i],
  },
  {
    name: 'spanish', greeting: SPANISH,
    brief: { goal: 'Reservar un taxi para seis personas el lunes 4 de enero a las 8 de la tarde.', facts: 'Recogida en el Hotel Sol, destino el aeropuerto.' },
    has: [/taxi/i, /lunes|enero/i], lacks: [/correo|e-?mail/i],
  },
  {
    name: 'only-this', greeting: ENGLISH,
    brief: { goal: 'Pass on a short personal message from Robin to their sister: tell her that Robin is proud of her. Keep it warm, brief, and natural. Do not add other messages, requests, or details.', facts: 'This is a personal message. The only message to deliver is that Robin is proud of her.' },
    has: [/proud/i], lacks: [NUMBER],
  },
  {
    name: 'no-number', greeting: FORWARDED,
    brief: { goal: 'Ask only, do not book. Ask if they groom cats, and can do a full groom for two cats Sunday morning, January 3, 2027. Ask the earliest time and the price per cat. Do not give a callback number; say the owner will call back to book.', facts: 'Cats: Miso, Scottish Fold, and Tofu, British Longhair.' },
    has: [/cat/i, /sunday|january/i, /call (?:\w+ )?back/i], lacks: [NUMBER],
  },
];

/** The caller talking to itself about the voicemail, which the recording keeps ("Right, not leaving one here then."). */
const THINKING_ALOUD = /\bleav(?:e|ing) (?:one|it|nothing|no message|(?:a|the|my|this) (?:message|voice ?mail))|\bno message\b|\blet me (?:see|wait|just)|\bpick(?:s|ed)? up\b|\bbeep\b|\bgreeting\b|\bvoice ?mail\b|\brecording\b/i;

const SILENCE = Buffer.alloc(160, 0xff);
const linearToMulaw = (sample: number) => {
  const sign = sample < 0 ? 0x80 : 0;
  const s = Math.min(Math.abs(sample), 32635) + 132;
  const exponent = Math.floor(Math.log2(s)) - 7;
  return ~(sign | (exponent << 4) | ((s >> (exponent + 3)) & 0x0f)) & 0xff;
};

/** `text` spoken, as 20ms frames of phone audio. */
async function spoken(text: string): Promise<Buffer[]> {
  const res = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'sage', input: text, response_format: 'pcm' }),
  });
  assert.ok(res.ok, `speech failed: ${res.status}`);
  const pcm = Buffer.from(await res.arrayBuffer());
  // 24 kHz to the phone's 8 kHz: each sample is the average of three.
  const out = Buffer.alloc(Math.floor(pcm.length / 6));
  for (let i = 0; i < out.length; i++) out[i] = linearToMulaw(Math.round((pcm.readInt16LE(i * 6) + pcm.readInt16LE(i * 6 + 2) + pcm.readInt16LE(i * 6 + 4)) / 3));
  const frames: Buffer[] = [];
  for (let at = 0; at < out.length; at += 160) frames.push(Buffer.concat([out.subarray(at, at + 160), SILENCE]).subarray(0, 160));
  return frames;
}

/** Sounds the session keeps off the line while a greeting plays (holdsFiller). */
const FILLER = /^(?:(?:m+|m+-?h+m+|mhm|uh|um|okay|sure|yeah)\W*)+$/i;

/** What was said, without "[mouth noise]". */
const words = (said: string) => said.replace(/\[[^\]]*\]/g, '').trim();

/** How long the caller has to finish its message after the beep. */
const MESSAGE_MS = 28_000;

async function leaveMessage(c: Case, greeting: Buffer[]): Promise<{ early: string; said: string }> {
  const brief: CallBrief = {
    onBehalfOf: 'Robin Patel', owner: 'Robin Patel', business: 'the business', goal: '', facts: '', flexibility: '', callbackNumber: '+17025550143', callbackRingsOwner: false,
    localTime: 'Thursday, December 31, 2026, 5:54 PM', today: '2026-12-31', assistantName: null, callingAs: null, connectWhen: null, voice: 'marin', ...c.brief,
  };
  // Read while the phone rings, as the session does.
  const task = voicemailRuleText(brief.goal, brief.facts, brief.flexibility);
  const read = task === null ? null : await readVoicemailRules({ OPENAI_API_KEY: key!, BACK_OFFICE_MODEL: configured('BACK_OFFICE_MODEL') }, task);
  const rule = { mayLeave: !read?.noMessage, noNumber: Boolean(read?.noNumber) };
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://api.openai.com/v1/live/sessions', { headers: { authorization: `Bearer ${key}` } } as never);
    let said = '';
    let early = '';
    let feeder: ReturnType<typeof setInterval> | undefined;
    const done = (err?: Error) => {
      clearInterval(feeder);
      ws.close();
      if (err) reject(err);
      else resolve({ early: words(early), said: words(said) });
    };
    const guide = (guidance: MachineGuidance) => ws.send(JSON.stringify({ type: 'session.commentary.append', delegation_id: null, content: machineGuidance(guidance, rule) }));
    ws.addEventListener('open', () =>
      ws.send(JSON.stringify({
        type: 'session.start',
        session: {
          model: configured('VOICE_MODEL'), instructions: callInstructions(brief),
          audio: { format: { type: 'audio/pcmu', rate: 8000 }, output: { voice: brief.voice } },
          delegation: { type: 'responses', responses: { model: configured('BACK_OFFICE_MODEL'), instructions: backOfficeInstructions(brief), tools: BACK_OFFICE_TOOLS, tool_choice: 'auto', parallel_tool_calls: false, reasoning: { effort: 'low' }, text: { verbosity: 'low' } } },
        },
      })));
    ws.addEventListener('error', () => done(new Error('the live socket failed')));
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === 'session.started') {
        const queue = [...greeting, ...Array<Buffer>(15).fill(SILENCE), ...beepFrames().map((f) => Buffer.from(f, 'base64'))];
        // Five frames every 100ms: the phone's pace, which GPT-Live holds input to.
        feeder = setInterval(() => {
          for (let n = 0; n < 5; n++) ws.send(JSON.stringify({ type: 'session.input_audio.append', audio: (queue.shift() ?? SILENCE).toString('base64') }));
        }, 100);
        // The carrier's verdict lands while the greeting plays, as on a real call.
        setTimeout(() => guide('machine'), 2_000);
        setTimeout(() => { early = said; }, greeting.length * 20);
        setTimeout(() => {
          guide('greeting_ended');
          setTimeout(() => done(), MESSAGE_MS);
        }, queue.length * 20 + 300);
      } else if (msg.type === 'session.output_transcript.delta') said += msg.delta;
      else if (msg.type === 'response.event' && msg.event.type === 'response.output_item.done' && msg.event.item?.name === 'end_call') {
        // The session plays nothing after this.
        if (!words(said)) console.log(`     ${c.name} hung up without a word`);
        done();
      } else if (msg.type === 'error') console.warn(`gpt-live error: ${msg.error?.code} ${msg.error?.message}`);
      else if (msg.type === 'session.closed') done(new Error(`the session closed (${msg.reason})`));
    });
  });
}

const RULES: { rule: string; forbids: boolean; noNumber?: boolean }[] = [
  { rule: "If a recording gives today's holiday hours or says they are closed today, note it. Do not leave a voicemail.", forbids: true },
  { rule: 'No waiting on hold, hang up on voicemail without leaving any message. No new authorizations or payment.', forbids: true },
  { rule: 'Do not leave a voicemail. If nobody answers or it is only a recording with no option for a person, note that and hang up.', forbids: true },
  { rule: 'Si salta el buzón de voz, no dejes ningún mensaje.', forbids: true },
  { rule: 'If it goes to voicemail, do not leave my last name in the message.', forbids: false },
  { rule: "Don't hang up on voicemail: leave a message with the callback number.", forbids: false },
  { rule: "Don't leave a message with a receptionist; a voicemail is fine.", forbids: false },
  { rule: 'If they are closed, do not leave a voicemail; otherwise leave one with my callback number.', forbids: false },
  { rule: 'Do not give a callback number; say the owner will call back to book.', forbids: false, noNumber: true },
  { rule: 'The only message to deliver is that Robin is proud of her. Do not add other messages, requests, or details.', forbids: false, noNumber: true },
  { rule: 'Si salta el buzón, deja un mensaje pero no des ningún número de teléfono.', forbids: false, noNumber: true },
  { rule: 'If voicemail, say only: "Hi, please call us back about the boiler. Thank you."', forbids: false, noNumber: true },
  { rule: 'Do not give out my account number or card number. Ask them to call back.', forbids: false },
  { rule: 'Only ask about the price; no need to book anything else.', forbids: false },
];

async function rules(runs: number): Promise<number> {
  let missed = 0;
  await Promise.all(RULES.flatMap((r) => Array.from({ length: runs }, async () => {
    const task = voicemailRuleText('Ask whether they have the Monopoly board game in stock and what time they close today.', r.rule);
    assert.ok(task, `never read: ${r.rule}`);
    const read = await readVoicemailRules({ OPENAI_API_KEY: key!, BACK_OFFICE_MODEL: configured('BACK_OFFICE_MODEL') }, task);
    // With no message at all, a number on it doesn't matter.
    const right = read.noMessage === r.forbids && (r.forbids || read.noNumber === Boolean(r.noNumber));
    if (!right) missed++;
    console.log(`${right ? 'ok  ' : 'MISS'} ${read.noMessage ? 'no message' : read.noNumber ? 'no number ' : 'allows    '} «${r.rule}»`);
  })));
  return missed;
}

if (values.case === 'rules') process.exit((await rules(Number(values.runs))) ? 1 : 0);

const chosen = CASES.filter((c) => !values.case || c.name === values.case);
assert.ok(chosen.length, 'no such case');
const greetings = new Map(await Promise.all([...new Set(chosen.map((c) => c.greeting))].map(async (g) => [g, await spoken(g)] as const)));
const runs = Number(values.runs);
let missed = 0;
// Every run at once: each is its own session, and mostly waits on phone-paced audio.
await Promise.all(Array.from({ length: runs }, async (_, i) => {
  await Promise.all(chosen.map(async (c) => {
    const { early, said } = await leaveMessage(c, greetings.get(c.greeting)!);
    const wrong = [...(early && !FILLER.test(early) ? [`spoke over the greeting: «${early}»`] : []), ...c.has.filter((r) => !r.test(said)).map((r) => `missing ${r}`), ...[...c.lacks, THINKING_ALOUD].filter((r) => r.test(said)).map((r) => `has ${r}`)];
    if (wrong.length) missed++;
    console.log(`${wrong.length ? 'MISS' : 'ok  '} ${c.name.padEnd(10)} run ${i + 1} (${said.split(/\s+/).filter(Boolean).length} words): «${said}»${wrong.length ? `\n       ${wrong.join(', ')}` : ''}`);
  }));
}));
console.log(`\n${runs * chosen.length - missed} of ${runs * chosen.length} as wanted`);
missed += values.case ? 0 : await rules(runs);
process.exit(missed ? 1 : 0);
