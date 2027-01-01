import { callPath } from '../lib/call-schema';
import { hmacHex, safeEqual } from '../lib/keys';
import { recordingOutput } from '../lib/recording-schema';
import { telnyx, type TelnyxRecording } from '../lib/telnyx';
import { ACTIVE, CallError, calls, type CallRow } from './calls';

/** Every recording the carrier holds of a call's phone leg, in any state. Never talks to a live session. */
export async function carrierRecordings(env: Env, row: Pick<CallRow, 'telnyx_call_control_id'>): Promise<TelnyxRecording[]> {
  const provider = telnyx(env);
  const controlId = row.telnyx_call_control_id;
  if (!controlId) return [];
  const saved = await env.DB.prepare('SELECT call_leg_id FROM call_provider_legs WHERE call_control_id = ?').bind(controlId).first<{ call_leg_id: string }>();
  const legId = saved?.call_leg_id ?? await provider.callLeg(controlId);
  if (legId && !saved) await env.DB.prepare('INSERT OR IGNORE INTO call_provider_legs (call_control_id, call_leg_id) VALUES (?, ?)').bind(controlId, legId).run();
  return provider.recordings(controlId, legId ?? undefined);
}

/**
 * What the call goes by while it is still going, instead of a refusal: the carrier saves its
 * recording when it ends, so there is none yet, and the transcript so far is on the call itself.
 * bhairav@characterquilt.com's agent asked mid-call and was refused with a 409 (Dec 21).
 */
const LIVE_MESSAGE = `This call is still going, so it has no recording yet: it is saved when the call ends, ready about a minute after. Until then, what has been said so far is in the call's live transcript (call4me_get_call, or GET ${callPath}). Request recordings again once the call has finished.`;

/** User access only. Nothing here talks to a live session or changes call state. */
export async function getCallRecordings(env: Env, accountId: string, callId: string) {
  const row = await calls(env.DB).forAccount(accountId, callId);
  if (ACTIVE.includes(row.status)) return recordingOutput.parse({ call_id: row.id, recordings: [], live: true, message: LIVE_MESSAGE });
  const records = await carrierRecordings(env, row);
  const recordings = records.filter((r) => r.status === 'completed' && (r.download_urls?.mp3 || r.download_urls?.wav)).map((r) => ({
    id: r.id,
    download_urls: {
      ...(r.download_urls?.mp3 ? { mp3: r.download_urls.mp3 } : {}),
      ...(r.download_urls?.wav ? { wav: r.download_urls.wav } : {}),
    },
    duration_millis: r.duration_millis ?? null,
    started_at: r.recording_started_at ?? null,
    ended_at: r.recording_ended_at ?? null,
  }));
  return recordingOutput.parse({
    call_id: row.id,
    recordings,
    message: recordings.length ? 'Download links expire after an hour. Request recordings again for fresh links. Only share these links with the user.' : 'No recording is available for this call yet. It may still be processing, or no recording was saved.',
  });
}

/**
 * A fresh link to one recording of a call in one format, or null when the call has no such
 * recording or format, as for a call still going. Ownership comes from getCallRecordings.
 */
export async function recordingUrl(env: Env, accountId: string, callId: string, recordingId: string, format: 'mp3' | 'wav'): Promise<string | null> {
  const { recordings } = await getCallRecordings(env, accountId, callId);
  return recordings.find((r) => r.id === recordingId)?.download_urls[format] ?? null;
}

const LINK_TTL_MS = 3_600_000;
const linkSignature = async (env: Env, callId: string, recordingId: string, format: string, expires: string) =>
  (await hmacHex(env.BETTER_AUTH_SECRET, `recording-link:${callId}:${recordingId}:${format}:${expires}`)).slice(0, 32);

/**
 * getCallRecordings with links of our own, for an agent or the API to hand on. The carrier's are
 * 10-minute storage URLs of about 400 characters, which an assistant has to copy out
 * exactly: one character off and the user gets an XML SignatureDoesNotMatch error (Blake, Jan 1).
 */
export async function linkedRecordings(env: Env, origin: string, accountId: string, callId: string) {
  const result = await getCallRecordings(env, accountId, callId);
  const expires = (Date.now() + LINK_TTL_MS).toString(36);
  const recordings = await Promise.all(result.recordings.map(async (r) => ({
    ...r,
    download_urls: Object.fromEntries(await Promise.all(Object.keys(r.download_urls).map(async (format) =>
      [format, `${origin}/recordings/${callId}/${r.id}/${expires}-${await linkSignature(env, callId, r.id, format, expires)}.${format}`]))),
  })));
  return recordingOutput.parse({ ...result, recordings });
}

/** The audio behind a linkedRecordings link, or null when the link is altered or expired or the recording is gone. */
export async function linkedAudio(env: Env, link: { callId: string; recordingId: string; expires: string; signature: string; format: 'mp3' | 'wav' }, range?: string): Promise<Response | null> {
  const { callId, recordingId, expires, signature, format } = link;
  if (!safeEqual(signature, await linkSignature(env, callId, recordingId, format, expires)) || parseInt(expires, 36) < Date.now()) return null;
  const call = await calls(env.DB).byId(callId);
  if (!call) return null;
  const url = await recordingUrl(env, call.account_id, callId, recordingId, format).catch((err: unknown) => {
    if (err instanceof CallError) return null;
    throw err;
  });
  if (!url) return null;
  const audio = await fetch(url, { headers: range ? { range } : {} });
  if (!audio.ok && audio.status !== 416) throw new Error(`recording storage answered ${audio.status}`);
  const headers = new Headers({ 'content-type': format === 'mp3' ? 'audio/mpeg' : 'audio/wav', 'accept-ranges': 'bytes', 'content-disposition': `inline; filename="${callId}.${format}"` });
  for (const name of ['content-length', 'content-range']) {
    const value = audio.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(audio.body, { status: audio.status, headers });
}
