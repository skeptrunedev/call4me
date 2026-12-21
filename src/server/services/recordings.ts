import { callPath } from '../lib/call-schema';
import { recordingOutput } from '../lib/recording-schema';
import { telnyx, type TelnyxRecording } from '../lib/telnyx';
import { ACTIVE, calls, type CallRow } from './calls';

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
    message: recordings.length ? 'Download links may expire. Request recordings again for fresh links. Only share these links with the user.' : 'No recording is available for this call yet. It may still be processing, or no recording was saved.',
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
