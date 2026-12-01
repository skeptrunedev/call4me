/**
 * The ivr probe's test number (routes/ivr-probe.ts), pointed at one of staging's replica phone lines
 * for a staging test. A Telnyx TeXML application named "ivr probe" holds the number; its URL is the
 * scenario the number plays, and is put back when the test is done (restore).
 */
import { existsSync, readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';

if (!process.env.TELNYX_API_KEY && existsSync('.dev.vars')) loadEnvFile('.dev.vars');
const telnyxKey = process.env.TELNYX_API_KEY;
if (!telnyxKey) throw new Error('TELNYX_API_KEY is not set (nor in .dev.vars)');

async function telnyx(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`https://api.telnyx.com/v2${path}`, { method, headers: { authorization: `Bearer ${telnyxKey}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new Error(`Telnyx ${method} ${path}: ${res.status} ${JSON.stringify(json.errors ?? json).slice(0, 300)}`);
  return json.data;
}

/** Point the probe number at `path` (e.g. /probe/ivr/costco) on staging's site. */
export async function pointProbe(path: string): Promise<{ number: string; restore: () => Promise<void> }> {
  const host = readFileSync('wrangler.staging.jsonc', 'utf8').match(/"CANONICAL_HOST":\s*"([^"]+)"/)?.[1];
  if (!host) throw new Error('no CANONICAL_HOST in wrangler.staging.jsonc');
  const apps = (await telnyx('GET', '/texml_applications?page[size]=50')) as { id: string; friendly_name: string; voice_url: string }[];
  const app = apps.find((a) => /ivr probe/i.test(a.friendly_name));
  if (!app) throw new Error('no TeXML application named "ivr probe" on the Telnyx account');
  const number = ((await telnyx('GET', `/phone_numbers?filter[connection_id]=${app.id}`)) as { phone_number: string }[])[0]?.phone_number;
  if (!number) throw new Error(`the ivr probe app (${app.friendly_name}) has no number`);
  const original = app.voice_url;
  // A run that died before putting it back leaves it on staging, and its real scenario unknown.
  if (original.includes(host)) throw new Error(`the probe still plays staging's ${original}: a run didn't put it back. Point it at its usual scenario first.`);
  await telnyx('PATCH', `/texml_applications/${app.id}`, { friendly_name: app.friendly_name, voice_url: `https://${host}${path}` });
  console.log(`probe ${number} now plays staging's ${path}; it was ${original}`);
  return {
    number,
    restore: async () => {
      await telnyx('PATCH', `/texml_applications/${app.id}`, { friendly_name: app.friendly_name, voice_url: original });
      console.log(`probe app put back to ${original}`);
    },
  };
}
