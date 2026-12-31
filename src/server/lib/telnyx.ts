/**
 * The few Telnyx Call Control and Numbers endpoints call4me uses.
 * Docs: developers.telnyx.com/api-reference (dial incl. supervise_call_control_id, switch_supervisor_role,
 * hangup, send_dtmf, answer, streaming_start, streaming_stop,
 * available_phone_numbers, number_orders, phone_numbers, requirement_groups, outbound_voice_profiles,
 * verified_numbers)
 * and .../receiving-webhooks for signatures.
 */

/**
 * Answering machine detection on the calls we place: premium (speech recognition, with beep
 * detection) plus Apple call screening. Its webhooks drive voice/voicemail.ts.
 */
const ANSWERING_MACHINE_DETECTION = 'premium_ios_call_screening_detection';

const API = 'https://api.telnyx.com/v2';

type TelnyxEnv = Pick<Env, 'TELNYX_API_KEY' | 'TELNYX_CONNECTION_ID'>;

export class TelnyxError extends Error {
  constructor(
    message: string,
    public status: number,
    /** Telnyx's own explanation, without the request line. */
    public detail = '',
  ) {
    super(message);
  }
}

/** Telnyx refused a command because the call already ended: "This call is no longer active and can't receive commands." */
export function callEnded(err: unknown): boolean {
  return err instanceof TelnyxError && err.status === 422 && /no longer active/i.test(err.detail);
}

/**
 * Telnyx listed a number for sale that another of its customers already holds: "Numbers ['+1…'] are
 * already purchased. Please search for and order other numbers". The listing can lag the sale
 * (call_c5vfdkq7yf54z2rv's free number, Dec 31, 2026; the number was never ours).
 */
export function soldElsewhere(err: unknown): boolean {
  return err instanceof TelnyxError && err.status === 409 && /already purchased/i.test(err.detail);
}

/** Telnyx refused a stream because the call's one slot is taken: "Limit of maximum concurrent bidirectional RTP streaming session reached (1)". */
export function streamSlotTaken(err: unknown): boolean {
  return err instanceof TelnyxError && err.status === 422 && /maximum concurrent .*streaming/i.test(err.detail);
}

async function call<T>(env: TelnyxEnv, method: string, path: string, body?: unknown, options?: { idempotencyKey: string; signal: AbortSignal }): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.TELNYX_API_KEY}`,
      'content-type': 'application/json',
      accept: 'application/json',
      ...(options && { 'Idempotency-Key': options.idempotencyKey }),
    },
    signal: options?.signal,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 500);
    try {
      const j = JSON.parse(text) as { errors?: { title?: string; detail?: string }[] };
      detail = j.errors?.map((e) => e.detail ?? e.title).join('; ') || detail;
    } catch {
      // Not JSON. An HTML page is from Telnyx's Cloudflare, in front of the API (a firewall block, an
      // outage). Keep its title, error code and ray id: Telnyx support needs the code and ray to find
      // the rule that fired. A Kazakh user's requests got "Attention Required! | Cloudflare" pages on
      // Dec 30, 2026 (Telnyx #1090647), and the raw text was cut off before either.
      const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1]?.trim();
      if (title) {
        const code = /\bError\s*(?:<[^>]*>\s*)*(\d{4})\b/i.exec(text)?.[1];
        const ray = res.headers.get('cf-ray') ?? /Ray ID:?\s*(?:<[^>]*>\s*)*([0-9a-f]{16})/i.exec(text)?.[1];
        detail = [title, code && `error ${code}`, ray && `cf-ray ${ray}`].filter(Boolean).join(', ');
      }
    }
    throw new TelnyxError(`telnyx ${method} ${path}: ${res.status} ${detail}`, res.status, detail);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

export interface AvailableNumber {
  phoneNumber: string;
  /** What Telnyx charges once when the number is bought, in US cents (rounded up). */
  upfrontCents: number;
  /** What Telnyx charges every month the number is kept, in US cents (rounded up). */
  monthlyCents: number;
}

/** A number order: still pending (regulatory review abroad), done, or turned down for good. */
export type NumberOrderStatus = 'pending' | 'success' | 'failure';
/** Telnyx's order statuses: pending, success, failure, and deleted or cancelled for one taken back. */
const orderStatus = (s: string): NumberOrderStatus => (s === 'pending' || s === 'success' ? s : 'failure');

/** Telnyx quotes dollars as decimal strings ("1.00000"). */
const toCents = (dollars: string) => Math.ceil(Number(dollars) * 100 - 1e-9);

export interface TelnyxRecording {
  id: string;
  call_control_id: string | null;
  call_leg_id?: string;
  status: string;
  download_urls?: { mp3?: string | null; wav?: string | null } | null;
  duration_millis?: number;
  recording_started_at?: string;
  recording_ended_at?: string;
}

/**
 * Bidirectional G.711 u-law over RTP both ways: the same format GPT-Live speaks, so no transcoding.
 * The caller's audio goes to both legs: on Telnyx's default ("opposite") only the business heard it,
 * and a person listening in as a supervisor heard the business answering a caller they couldn't
 * hear (Alex, Nov 23). Measured on staging, "both" reaches the business and the listener, and
 * neither the caller nor the business hears itself.
 */
const STREAM = {
  stream_track: 'inbound_track',
  stream_codec: 'PCMU',
  stream_bidirectional_mode: 'rtp',
  stream_bidirectional_codec: 'PCMU',
  stream_bidirectional_target_legs: 'both',
} as const;

/**
 * Inbound calls are recorded like outbound ones. Outbound recording comes from the outbound voice
 * profile (record all, single channel, wav), which never applies to a call we answer, so the
 * answer command asks for the same recording itself.
 */
export const INBOUND_RECORDING = { record: 'record-from-answer', record_channels: 'single', record_format: 'wav' } as const;

const PERSON_LEG = '|person';
export const clientState = (callId: string) => btoa(callId);
/** The person's own phone, patched into a call: same call id, marked so its hang-up doesn't end the call. */
export const personClientState = (callId: string) => btoa(`${callId}${PERSON_LEG}`);
export const readClientState = (s: string | undefined | null): { callId: string; personLeg: boolean } | null => {
  if (!s) return null;
  try {
    const raw = atob(s);
    return raw.endsWith(PERSON_LEG) ? { callId: raw.slice(0, -PERSON_LEG.length), personLeg: true } : { callId: raw, personLeg: false };
  } catch {
    return null;
  }
};

/**
 * The highest carrier rate per minute (USD) our outbound profile accepts. Destinations above the
 * standard price are billed at their own higher price (lib/rates.ts), set from the dearest rate
 * under this cap (scripts/destination-prices.ts), so the cap opens nothing billed at a loss from a
 * US caller ID; premium-rate numbers are refused before dialing (lib/phone.ts). $1.00 since Dec 28,
 * 2026: every Moroccan, Algerian and Tunisian mobile rate is $0.95 to $1.00, so under the old $0.80
 * cap the carrier refused every call to them (D24, soufiane.khalil's call_2i12lfhlf2a4r9ef) while
 * they were listed at landline prices.
 */
export const MAX_DESTINATION_RATE = 1;

export function telnyx(env: TelnyxEnv) {
  return {
    /** The tag ties a delivery receipt to its submission even if the webhook beats this response. */
    async sendText(from: string, to: string, text: string, profile: string, requestId: string) {
      const result = await call<{ data?: { id?: string; to?: { status?: string }[] } }>(env, 'POST', '/messages', {
        from, to, text, type: 'SMS', messaging_profile_id: profile, use_profile_webhooks: true, tags: [requestId],
      }, { idempotencyKey: requestId, signal: AbortSignal.timeout(15_000) });
      if (!result.data?.id) throw new TelnyxError('missing message id', 502);
      return { id: result.data.id, status: result.data.to?.[0]?.status };
    },

    /** Recover an exact historical association from original provider webhook payloads. */
    async callLeg(callControlId: string): Promise<string | null> {
      const legs = new Set<string>();
      for (let page = 1; page <= 100; page++) {
        const query = new URLSearchParams({ 'filter[webhook][contains]': callControlId, 'filter[event_type]': 'call.hangup', 'page[number]': String(page), 'page[size]': '100' });
        const result = await call<{ data: { webhook?: { payload?: { call_control_id?: string; call_leg_id?: string } } }[]; meta: { total_pages: number } }>(env, 'GET', `/webhook_deliveries?${query}`);
        if (!Array.isArray(result.data) || !Number.isInteger(result.meta?.total_pages) || result.meta.total_pages < 0) throw new TelnyxError('invalid webhook history response', 502);
        for (const event of result.data) {
          const p = event.webhook?.payload;
          if (p?.call_control_id === callControlId && p.call_leg_id) legs.add(p.call_leg_id);
        }
        if (legs.size > 1) throw new TelnyxError('conflicting call leg identifiers', 502);
        if (page >= result.meta.total_pages) return [...legs][0] ?? null;
      }
      throw new TelnyxError('too many webhook history pages', 502);
    },

    /**
     * The legs that rang the person into a call (dialPerson), one per time they were rung, from
     * their hangup webhooks. The outbound voice profile records those legs separately from the
     * call itself, so deleting a call's recordings (services/zdr.ts) needs them too.
     */
    async personLegs(callId: string): Promise<{ controlId: string; legId: string }[]> {
      const state = personClientState(callId);
      const legs = new Map<string, string>();
      for (let page = 1; page <= 100; page++) {
        const query = new URLSearchParams({ 'filter[webhook][contains]': state, 'filter[event_type]': 'call.hangup', 'page[number]': String(page), 'page[size]': '100' });
        const result = await call<{ data: { webhook?: { payload?: { client_state?: string; call_control_id?: string; call_leg_id?: string } } }[]; meta: { total_pages: number } }>(env, 'GET', `/webhook_deliveries?${query}`);
        if (!Array.isArray(result.data) || !Number.isInteger(result.meta?.total_pages) || result.meta.total_pages < 0) throw new TelnyxError('invalid webhook history response', 502);
        for (const event of result.data) {
          const p = event.webhook?.payload;
          if (p?.client_state === state && p.call_control_id && p.call_leg_id) legs.set(p.call_leg_id, p.call_control_id);
        }
        if (page >= result.meta.total_pages) return [...legs].map(([legId, controlId]) => ({ controlId, legId }));
      }
      throw new TelnyxError('too many webhook history pages', 502);
    },

    /** Fresh download links for one call. Control IDs are not call leg IDs. */
    async recordings(callControlId: string, callLegId?: string): Promise<TelnyxRecording[]> {
      const recordings: TelnyxRecording[] = [];
      for (let page = 1; page <= 100; page++) {
        const field = callLegId ? 'call_leg_id' : 'call_control_id';
        const query = new URLSearchParams({ [`filter[${field}]`]: callLegId ?? callControlId, 'page[number]': String(page), 'page[size]': '100' });
        const result = await call<{ data: TelnyxRecording[]; meta: { total_pages: number } }>(env, 'GET', `/recordings?${query}`);
        if (!Array.isArray(result.data) || !Number.isInteger(result.meta?.total_pages) || result.meta.total_pages < 0) {
          throw new TelnyxError('invalid recordings response', 502);
        }
        // Fail closed if the provider ever ignores its filter. Never expose another call.
        if (result.data.some((r) => callLegId ? r.call_leg_id !== callLegId || (r.call_control_id && r.call_control_id !== callControlId) : r.call_control_id !== callControlId)) throw new TelnyxError('recording call mismatch', 502);
        recordings.push(...result.data);
        if (page >= result.meta.total_pages) return recordings;
      }
      throw new TelnyxError('too many recording pages', 502);
    },

    /** Delete a recording for good (zero data retention, services/zdr.ts). One already gone counts as deleted. */
    async deleteRecording(recordingId: string): Promise<void> {
      try {
        await call(env, 'DELETE', `/recordings/${encodeURIComponent(recordingId)}`);
      } catch (err) {
        if (!(err instanceof TelnyxError && err.status === 404)) throw err;
      }
    },

    /** Place an outbound call. The outbound voice profile records it. */
    async dial(opts: { to: string; from: string; webhookUrl: string; streamUrl: string; callId: string; timeLimitSecs: number }): Promise<string> {
      const r = await call<{ data: { call_control_id: string } }>(env, 'POST', '/calls', {
        connection_id: env.TELNYX_CONNECTION_ID,
        to: opts.to,
        from: opts.from,
        webhook_url: opts.webhookUrl,
        client_state: clientState(opts.callId),
        timeout_secs: 40,
        time_limit_secs: opts.timeLimitSecs,
        stream_url: opts.streamUrl,
        answering_machine_detection: ANSWERING_MACHINE_DETECTION,
        ...STREAM,
      });
      return r.data.call_control_id;
    },

    /** Answer an inbound call, record it (unless the account has zero data retention), and stream it the same way. */
    async answer(callControlId: string, opts: { webhookUrl: string; streamUrl: string; callId: string; timeLimitSecs: number; record: boolean }): Promise<void> {
      await call(env, 'POST', `/calls/${encodeURIComponent(callControlId)}/actions/answer`, {
        webhook_url: opts.webhookUrl,
        client_state: clientState(opts.callId),
        time_limit_secs: opts.timeLimitSecs,
        stream_url: opts.streamUrl,
        ...STREAM,
        ...(opts.record ? INBOUND_RECORDING : {}),
      });
    },

    /** Reattach the media stream to a live call whose stream dropped (the session restarted). */
    async startStreaming(callControlId: string, streamUrl: string): Promise<void> {
      await call(env, 'POST', `/calls/${encodeURIComponent(callControlId)}/actions/streaming_start`, { stream_url: streamUrl, ...STREAM });
    },

    /** Stop every media stream on the call (no stream_id: "stops all streams associated with a given call_control_id"). */
    async stopStreaming(callControlId: string): Promise<void> {
      await call(env, 'POST', `/calls/${encodeURIComponent(callControlId)}/actions/streaming_stop`, {});
    },

    /**
     * Turn an incoming call away. A caller already gone (422) is the state we wanted, as for hangup:
     * thrown, it skipped recording the refusal for the owner's add-credits email, failed the webhook,
     * and Telnyx's retries logged the refusal three times (grigsbym06's number, Dec 15).
     */
    async reject(callControlId: string): Promise<void> {
      try {
        await call(env, 'POST', `/calls/${encodeURIComponent(callControlId)}/actions/reject`, { cause: 'USER_BUSY' });
      } catch (err) {
        if (!(err instanceof TelnyxError && err.status === 422)) throw err;
      }
    },

    async hangup(callControlId: string): Promise<void> {
      try {
        await call(env, 'POST', `/calls/${encodeURIComponent(callControlId)}/actions/hangup`, {});
      } catch (err) {
        // 422 means the call already ended, which is the state we wanted.
        if (!(err instanceof TelnyxError && err.status === 422)) throw err;
      }
    },

    /**
     * Ring the person as a "monitor" supervisor of the call: they hear both ends, but nobody hears
     * them. Ringing to join, they are put on the call (switchSupervisorRole on the call being
     * supervised, to barge) once they answer; a listener joins by pressing 1, which arrives
     * as call.dtmf.received. Telnyx refuses every command on a supervisor leg itself (422
     * "Supervisor calls do not support commands"), so nothing can be played to them.
     */
    async dialPerson(opts: { to: string; from: string; webhookUrl: string; callId: string; superviseControlId: string; timeLimitSecs: number }): Promise<string> {
      const r = await call<{ data: { call_control_id: string } }>(env, 'POST', '/calls', {
        connection_id: env.TELNYX_CONNECTION_ID,
        to: opts.to,
        from: opts.from,
        webhook_url: opts.webhookUrl,
        client_state: personClientState(opts.callId),
        timeout_secs: 20,
        time_limit_secs: opts.timeLimitSecs,
        supervise_call_control_id: opts.superviseControlId,
        supervisor_role: 'monitor',
      });
      return r.data.call_control_id;
    },

    /** barge: they hear and are heard by both ends; monitor: they only listen. */
    async switchSupervisorRole(callControlId: string, role: 'barge' | 'monitor'): Promise<void> {
      await call(env, 'POST', `/calls/${encodeURIComponent(callControlId)}/actions/switch_supervisor_role`, { role });
    },

    /** Play an mp3 to this leg only (target_legs self): on a supervisor leg, the call never hears it. */
    async playAudio(callControlId: string, audioUrl: string): Promise<void> {
      await call(env, 'POST', `/calls/${encodeURIComponent(callControlId)}/actions/playback_start`, { audio_url: audioUrl, target_legs: 'self' });
    },

    async sendDtmf(callControlId: string, digits: string): Promise<void> {
      await call(env, 'POST', `/calls/${encodeURIComponent(callControlId)}/actions/send_dtmf`, { digits, duration_millis: 250 });
    },

    /**
     * The first voice number for sale in `country` of `type`, preferably in `areaCode` (national
     * destination code), with what Telnyx charges for it. Null when none is for sale. Never
     * `exclude`: a number just given back to the carrier can be listed for sale again at once.
     */
    async availableNumber(opts: { country: string; type: string; areaCode?: string | null; exclude?: string | null }): Promise<AvailableNumber | null> {
      const search = async (ndc: string | null) => {
        const q = new URLSearchParams({ 'filter[country_code]': opts.country, 'filter[phone_number_type]': opts.type, 'filter[features][]': 'voice', 'filter[limit]': opts.exclude ? '2' : '1' });
        if (ndc) {
          q.set('filter[national_destination_code]', ndc);
          q.set('filter[best_effort]', 'true');
        }
        const r = await call<{ data: { phone_number: string; cost_information: { upfront_cost: string; monthly_cost: string; currency: string } }[] }>(env, 'GET', `/available_phone_numbers?${q}`);
        const n = r.data.find((d) => d.phone_number !== opts.exclude);
        if (!n) return null;
        if (n.cost_information.currency !== 'USD') throw new TelnyxError(`number prices in ${n.cost_information.currency}, not USD`, 502);
        return { phoneNumber: n.phone_number, upfrontCents: toCents(n.cost_information.upfront_cost), monthlyCents: toCents(n.cost_information.monthly_cost) };
      };
      return (opts.areaCode ? await search(opts.areaCode) : null) ?? (await search(null));
    },

    /**
     * Order `number` onto our Call Control connection, with the requirement group that holds its
     * country's paperwork when it needs one, labelled `reference` so findNumberOrder can find it
     * again. Orders complete asynchronously: a US or Canadian one in a few seconds, which this
     * waits up to `waitMs` for, but one abroad goes through regulatory review that takes minutes
     * to days, so it comes back pending and numberOrderStatus follows it from there.
     */
    async orderNumber(number: string, opts: { requirementGroupId?: string | null; reference?: string; waitMs: number }): Promise<{ id: string; status: NumberOrderStatus }> {
      const order = await call<{ data: { id: string; status: string } }>(env, 'POST', '/number_orders', {
        phone_numbers: [{ phone_number: number, ...(opts.requirementGroupId ? { requirement_group_id: opts.requirementGroupId } : {}) }],
        connection_id: env.TELNYX_CONNECTION_ID,
        ...(opts.reference ? { customer_reference: opts.reference } : {}),
      });
      let status = orderStatus(order.data.status);
      for (let waited = 0; waited < opts.waitMs && status === 'pending'; waited += 1500) {
        await new Promise((r) => setTimeout(r, 1500));
        status = await this.numberOrderStatus(order.data.id);
      }
      return { id: order.data.id, status };
    },

    /** Where a number order stands now. */
    async numberOrderStatus(id: string): Promise<NumberOrderStatus> {
      return orderStatus((await call<{ data: { status: string } }>(env, 'GET', `/number_orders/${encodeURIComponent(id)}`)).data.status);
    },

    /** The number order placed with `reference`, or null when none was. */
    async findNumberOrder(reference: string): Promise<{ id: string; status: NumberOrderStatus } | null> {
      const q = new URLSearchParams({ 'filter[customer_reference]': reference });
      const r = await call<{ data: { id: string; status: string }[] }>(env, 'GET', `/number_orders?${q}`);
      const o = r.data[0];
      return o ? { id: o.id, status: orderStatus(o.status) } : null;
    },

    /** Whether Telnyx still has the call up. A call it no longer knows (404) is over. */
    async callAlive(callControlId: string): Promise<boolean> {
      try {
        return Boolean((await call<{ data: { is_alive?: boolean } }>(env, 'GET', `/calls/${encodeURIComponent(callControlId)}`)).data.is_alive);
      } catch (err) {
        if (err instanceof TelnyxError && err.status === 404) return false;
        throw err;
      }
    },

    /** Every active number on our Telnyx account, with its number id and coverage phone number. */
    async activeNumbers(): Promise<{ id: string; phoneNumber: string }[]> {
      const out: { id: string; phoneNumber: string }[] = [];
      for (let page = 1; ; page++) {
        const q = new URLSearchParams({ 'filter[status]': 'active', 'page[size]': '250', 'page[number]': String(page) });
        const r = await call<{ data: { id: string; phone_number: string }[]; meta?: { total_pages?: number } }>(env, 'GET', `/phone_numbers?${q}`);
        out.push(...r.data.map((n) => ({ id: n.id, phoneNumber: n.phone_number })));
        if (page >= (r.meta?.total_pages ?? 1)) return out;
      }
    },

    /** Set the CNAM caller name on `numbers` in one Telnyx background job (up to 1000 per job). */
    async setCnam(numbers: string[], name: string): Promise<{ id: string; status: string }> {
      const r = await call<{ data: { id: string; status: string } }>(env, 'POST', '/phone_numbers/jobs/update_phone_numbers', {
        phone_numbers: numbers,
        voice: { cnam_listing: { cnam_listing_enabled: true, cnam_listing_details: name } },
      });
      return r.data;
    },

    /** A number our Telnyx account holds, with its status and the connection it rings; null when it holds no such number. */
    async ownedNumber(number: string): Promise<{ status: string; connectionId: string | null } | null> {
      const q = new URLSearchParams({ 'filter[phone_number]': number });
      const r = await call<{ data: { phone_number: string; status: string; connection_id?: string | null }[] }>(env, 'GET', `/phone_numbers?${q}`);
      const found = r.data.find((n) => n.phone_number === number);
      return found ? { status: found.status, connectionId: found.connection_id ?? null } : null;
    },

    /** Give a number back to Telnyx; its monthly charge stops. Already gone counts as released. */
    async releaseNumber(number: string): Promise<void> {
      const q = new URLSearchParams({ 'filter[phone_number]': number });
      const r = await call<{ data: { id: string; phone_number: string }[] }>(env, 'GET', `/phone_numbers?${q}`);
      const found = r.data.find((n) => n.phone_number === number);
      if (!found) return;
      await call(env, 'DELETE', `/phone_numbers/${encodeURIComponent(found.id)}`);
    },

    /**
     * Where Telnyx stands on `number` as caller ID: null when it has no record of it, else when it
     * was verified (null while its code hasn't been submitted). Telnyx keeps one verified list for
     * our whole account, so this says nothing about which call4me account proved it.
     */
    async verifiedNumber(number: string): Promise<{ verifiedAt: string | null } | null> {
      try {
        const r = await call<{ data: { verified_at?: string | null } }>(env, 'GET', `/verified_numbers/${encodeURIComponent(number)}`);
        return { verifiedAt: r.data.verified_at || null };
      } catch (err) {
        if (err instanceof TelnyxError && err.status === 404) return null;
        throw err;
      }
    },

    /** Send a verification code to `number` by text or by a call that reads it out (dialing `extension` once answered). */
    async requestVerification(number: string, method: 'sms' | 'call', extension?: string | null): Promise<void> {
      await call(env, 'POST', '/verified_numbers', { phone_number: number, verification_method: method, ...(extension ? { extension } : {}) });
    },

    /** Submit the code `number` received. Once accepted, the number can be the `from` of our calls. */
    async submitVerificationCode(number: string, code: string): Promise<void> {
      const r = await call<{ data?: { verified_at?: string | null } }>(env, 'POST', `/verified_numbers/${encodeURIComponent(number)}/actions/verify`, { verification_code: code });
      if (!r.data?.verified_at) throw new TelnyxError(`verifying ${number} returned no verified_at`, 502);
    },

    /** Take `number` off our verified caller IDs. Already gone counts as removed. */
    async deleteVerifiedNumber(number: string): Promise<void> {
      try {
        await call(env, 'DELETE', `/verified_numbers/${encodeURIComponent(number)}`);
      } catch (err) {
        if (!(err instanceof TelnyxError && err.status === 404)) throw err;
      }
    },

    /** "approved" once Telnyx has accepted a requirement group's paperwork. */
    async requirementGroupStatus(id: string): Promise<string> {
      return (await call<{ data: { status: string } }>(env, 'GET', `/requirement_groups/${encodeURIComponent(id)}`)).data.status;
    },

    /**
     * Let our outbound voice profile call `countries`. Telnyx refuses calls to countries missing
     * from the profile's whitelist, which starts as the US and Canada, and to any destination
     * whose rate is over the profile's cap, so the cap is raised to MAX_DESTINATION_RATE too.
     * Only ever adds and raises. Countries go by their ISO codes, which the profile takes for every
     * country we call (checked 2026-12-27), even where the price list files them under another code.
     */
    async allowDestinations(countries: string[]): Promise<void> {
      const app = await call<{ data: { outbound: { outbound_voice_profile_id: string } } }>(env, 'GET', `/call_control_applications/${encodeURIComponent(env.TELNYX_CONNECTION_ID)}`);
      const profileId = app.data.outbound.outbound_voice_profile_id;
      const profile = await call<{ data: { whitelisted_destinations: string[]; max_destination_rate: number | string | null } }>(env, 'GET', `/outbound_voice_profiles/${encodeURIComponent(profileId)}`);
      const allowed = profile.data.whitelisted_destinations;
      const missing = countries.filter((c) => !allowed.includes(c));
      const cap = profile.data.max_destination_rate;
      const capTooLow = cap !== null && Number(cap) < MAX_DESTINATION_RATE;
      if (!missing.length && !capTooLow) return;
      await call(env, 'PATCH', `/outbound_voice_profiles/${encodeURIComponent(profileId)}`, {
        whitelisted_destinations: [...allowed, ...missing],
        ...(capTooLow ? { max_destination_rate: MAX_DESTINATION_RATE } : {}),
      });
    },
  };
}

/**
 * Telnyx signs `${timestamp}|${rawBody}` with Ed25519; the public key is on the portal's
 * API keys page. Stale timestamps are rejected so a captured webhook cannot be replayed.
 */
export async function verifyTelnyxSignature(opts: { publicKeyB64: string; signatureB64: string | undefined; timestamp: string | undefined; body: string; toleranceSecs?: number; nowMs?: number }): Promise<boolean> {
  if (!opts.signatureB64 || !opts.timestamp) return false;
  const ts = Number(opts.timestamp);
  if (!Number.isFinite(ts) || Math.abs((opts.nowMs ?? Date.now()) / 1000 - ts) > (opts.toleranceSecs ?? 300)) return false;
  try {
    const key = await crypto.subtle.importKey('raw', b64bytes(opts.publicKeyB64), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, b64bytes(opts.signatureB64), new TextEncoder().encode(`${opts.timestamp}|${opts.body}`));
  } catch {
    return false;
  }
}

function b64bytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
