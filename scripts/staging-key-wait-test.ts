/**
 * A transfer that rings after a key, on staging: the wait counts as a hold and outlasts the call's
 * time limit, so our caller is still on the line when someone picks up.
 *
 *   npm run staging:key-wait-test [-- --ring 120]
 *
 * On call_ed97qwi09r6dx1wk (Nov 30) Bingo Wholesale's menu put our caller through to customer
 * service on 8, and the line rang with no words for 100s until the 3-minute limit hung up, with no
 * hold counted. The ivr probe's `transfer` scenario (routes/ivr-probe.ts) replays that line on the
 * probe's test number. This points the probe's TeXML app at staging's copy of it for the run and
 * places a 2-minute call from staging's business account: the wrap-up point comes 75s in
 * (session.ts: max(30, max_minutes * 60 - 45)s), about a minute into the ringing.
 *
 * Passes when a hold started on the ringing, the call ran past its limit, and our caller got Dana's
 * answer (aisle twelve) instead of being cut off. The TeXML app's URL is put back after the run.
 */
import { existsSync, readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { parseArgs } from 'node:util';
import { at, call, db, lines, printSides, sleep, untilAnswered, verdict, type Row } from './staging-api';

const { values } = parseArgs({ options: { ring: { type: 'string', default: '120' } } });
const RING_S = Number(values.ring);
const MAX_MINUTES = 2;

if (!process.env.TELNYX_API_KEY && existsSync('.dev.vars')) loadEnvFile('.dev.vars');
const telnyxKey = process.env.TELNYX_API_KEY;
if (!telnyxKey) throw new Error('TELNYX_API_KEY is not set (nor in .dev.vars)');
async function telnyx(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`https://api.telnyx.com/v2${path}`, { method, headers: { authorization: `Bearer ${telnyxKey}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new Error(`Telnyx ${method} ${path}: ${res.status} ${JSON.stringify(json.errors ?? json).slice(0, 300)}`);
  return json.data;
}

const host = readFileSync('wrangler.staging.jsonc', 'utf8').match(/"CANONICAL_HOST":\s*"([^"]+)"/)?.[1];
const apps = (await telnyx('GET', '/texml_applications?page[size]=50')) as { id: string; friendly_name: string; voice_url: string }[];
const app = apps.find((a) => /ivr probe/i.test(a.friendly_name));
if (!app) throw new Error('no TeXML application named "ivr probe" on the Telnyx account');
const probe = ((await telnyx('GET', `/phone_numbers?filter[connection_id]=${app.id}`)) as { phone_number: string }[])[0]?.phone_number;
if (!probe) throw new Error(`the ivr probe app (${app.friendly_name}) has no number`);

const original = app.voice_url;
await telnyx('PATCH', `/texml_applications/${app.id}`, { friendly_name: app.friendly_name, voice_url: `https://${host}/probe/ivr/transfer?ring=${RING_S}` });
console.log(`probe ${probe} now plays staging's transfer replica (${RING_S}s of ringback after 8); it was ${original}`);

let row: (Row & { hold_seconds: number; outcome: string | null }) | null = null;
try {
  const placed = await call('POST', '/calls', {
    to: probe,
    business: 'Brookside Wholesale',
    goal: 'Ask customer service whether they have nine inch aluminum pans in stock, and in which aisle.',
    category: 'general',
    details: { questions: 'Do you have nine inch aluminum pans in stock, and in which aisle?' },
    timezone: 'America/Los_Angeles',
    max_minutes: MAX_MINUTES,
  });
  const callId: string = placed.id;
  console.log(`placed ${callId}: ${MAX_MINUTES}-minute limit`);
  await untilAnswered(callId, placed.status);
  console.log(`answered at ${at(Date.now())}`);

  let status = 'in_progress';
  for (let i = 0; i < 240 && status === 'in_progress'; i++) {
    await sleep(2_000);
    status = (await call('GET', `/calls/${callId}`)).status;
  }
  if (status === 'in_progress') {
    await call('POST', `/calls/${callId}/hang-up`).catch(() => {});
    console.log('the call was still going 8 minutes in; hung it up');
  }
  console.log(`ended at ${at(Date.now())} (${status})`);
  await sleep(5_000);
  row = await db.prepare('SELECT id, account_id, direction, status, end_reason, answered_at, ended_at, transcript, hold_seconds, outcome FROM calls WHERE id = ?').bind(callId).first();
} finally {
  await telnyx('PATCH', `/texml_applications/${app.id}`, { friendly_name: app.friendly_name, voice_url: original });
  console.log(`probe app put back to ${original}`);
}

printSides([['our caller', row ?? undefined]]);
const ran = row?.answered_at && row.ended_at ? (row.ended_at - row.answered_at) / 1000 : 0;
const answer = lines(row ?? undefined).some((l) => l.role === 'them' && /aisle (?:twelve|12)/i.test(l.text));
console.log(`\nran ${ran.toFixed(0)}s, ${row?.hold_seconds ?? 0}s on hold, ended: ${row?.end_reason ?? '?'}`);
const passed = verdict([
  [`the ringing after the key counted as a hold (${row?.hold_seconds ?? 0}s, want at least ${Math.round(RING_S / 2)}s)`, (row?.hold_seconds ?? 0) >= RING_S / 2],
  [`the call ran past its ${MAX_MINUTES}-minute limit (${ran.toFixed(0)}s)`, ran > MAX_MINUTES * 60],
  ['our caller heard Dana answer (aisle twelve)', answer],
  ['the time limit did not hang up on the call', !/time limit/.test(row?.end_reason ?? '')],
]);
process.exit(passed ? 0 : 1);
