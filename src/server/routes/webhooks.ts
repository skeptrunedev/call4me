import { Hono } from 'hono';
import { textEvent } from '../services/texts';
import type Stripe from 'stripe';
import { stripeFor, type AppEnv } from '../lib/context';
import { now } from '../lib/ids';
import { readClientState, telnyx, verifyTelnyxSignature } from '../lib/telnyx';
import { calls, type Brief, type CallStatus, type TranscriptLine } from '../services/calls';
import { summarizeCall, summaryPrompt } from '../services/summary';
import { answerInbound, callPrice, pricePerMinute } from '../services/dialer';
import { isSupporterObject, supporters } from '../services/supporters';
import { topups, verifyWebhook } from '../services/topups';
import { autoTopups } from '../services/auto-topups';
import { sessionFor } from '../voice/stub';
import { machineEventOf } from '../voice/voicemail';
import { accounts } from '../services/accounts';
import { analytics } from '../services/analytics';
import { decodeFirstTouch } from '../lib/first-touch';
import { redditConversions } from '../lib/reddit';
import { errorText } from '../lib/errors';
import { outlive } from '../lib/outlive';
import { deliverCallWebhooks } from '../services/call-webhooks';

/** Played to the user's own phone when it picks up to join a call (public/static/audio). */

export const webhooks = new Hono<AppEnv>();

/** The written outcome of an answered call, from its final transcript. */
export async function writeRecap(env: Env, callId: string): Promise<void> {
  const db = calls(env.DB);
  const row = await db.byId(callId);
  if (!row || row.outcome || row.purged_at) return;
  const transcript = row.transcript ? (JSON.parse(row.transcript) as TranscriptLine[]) : [];
  try {
    // An incoming call from a number no task went to was only offered the open tasks
    // (services/dialer.ts answerInbound): it is filed under one once its caller showed it was theirs.
    const offered = row.direction === 'inbound' && !row.callback_for ? await db.offeredTasks(row) : [];
    const prompt = summaryPrompt(row, JSON.parse(row.brief) as Brief, transcript, offered);
    const { outcome, task } = await summarizeCall(env, prompt, offered.length);
    await db.saveOutcome(callId, outcome, task ? offered[task - 1] : null);
    if (outcome.result === 'done') {
      const account = await accounts(env.DB).byId(row.account_id);
      if (account) await redditConversions(env).queue(account, { trackingType: 'CUSTOM', customEventName: 'Task resolved', conversionId: `task_resolved:${callId}`, sourceRef: callId, at: row.ended_at ?? now(), website: false });
    }
  } catch (err) {
    console.error('recap failed', callId, errorText(err));
    await env.DB.prepare(`UPDATE calls SET error = COALESCE(error, ?) WHERE id = ?`).bind(`recap failed: ${String(err).slice(0, 300)}`, callId).run();
  }
}

/** How the call ended, for GA (services/analytics.ts; Meta does not get it). No numbers, names or transcript. */
async function reportCallEnded(env: Env, callId: string): Promise<void> {
  const row = await calls(env.DB).byId(callId);
  const account = row && (await accounts(env.DB).byId(row.account_id));
  if (!row || !account) return;
  const outcome = row.outcome ? (JSON.parse(row.outcome) as { result?: string }) : null;
  const params = {
    status: row.status,
    direction: row.direction,
    result: outcome?.result ?? 'no_recap',
    answered: row.answered_at !== null ? 1 : 0,
    talk_seconds: row.billed_seconds ?? 0,
    hold_seconds: row.hold_seconds ?? 0,
    person_seconds: row.person_seconds ?? 0,
    hangup_cause: row.hangup_cause ?? 'none',
    end_reason: row.end_reason ?? 'none',
    channel: row.channel ?? 'unknown',
    destination_country: row.destination_country ?? 'unknown',
    zero_data_retention: row.zdr === 1 ? 1 : 0,
    currency: 'USD',
    value: (row.cost_cents ?? 0) / 100,
  };
  await analytics(env).track(account, [{ name: 'call_ended', params }]);
  if (row.direction !== 'outbound' || row.status !== 'completed') return;
  // Only whether there is one completed call, and whether they span two days: each count stops at
  // 2, so an account with thousands of calls doesn't read all of them after every call it makes.
  const completed = await env.DB
    .prepare(
      `SELECT (SELECT COUNT(*) FROM (SELECT 1 FROM calls WHERE account_id = ?1 AND direction = 'outbound' AND status = 'completed' LIMIT 2)) AS calls,
              (SELECT COUNT(*) FROM (SELECT DISTINCT date(created_at / 1000, 'unixepoch') FROM calls WHERE account_id = ?1 AND direction = 'outbound' AND status = 'completed' LIMIT 2)) AS days`,
    )
    .bind(account.id)
    .first<{ calls: number; days: number }>();
  const reddit = redditConversions(env);
  if ((completed?.calls ?? 0) === 1) {
    await reddit.queue(account, { trackingType: 'CUSTOM', customEventName: 'First completed call', conversionId: `first_completed_call:${account.id}`, sourceRef: account.id, at: row.ended_at ?? now(), website: false });
    await analytics(env).track(account, [{ name: 'first_completed_call', params: { channel: row.channel ?? 'unknown', result: outcome?.result ?? 'no_recap', days_since_signup: Math.max(0, Math.round(((row.ended_at ?? now()) - account.created_at) / 86_400_000)) } }]);
  }
  if ((completed?.days ?? 0) >= 2) {
    await reddit.queue(account, { trackingType: 'CUSTOM', customEventName: 'Returning caller', conversionId: `returning_caller:${account.id}`, sourceRef: account.id, at: row.ended_at ?? now(), website: false });
    await analytics(env).track(account, [{ name: 'returning_caller', params: { channel: row.channel ?? 'unknown' } }]);
  }
}

// ---- Stripe: card top-ups and the blog's supporter tier

/**
 * Supporter subscriptions (services/supporters.ts) are tagged app=callbay, kind=supporter and
 * go to the supporter tier; everything else is credits. Neither path touches the other's
 * rows, and events from skillbay (same Stripe account) match neither.
 */

async function seen(db: D1Database, event: Stripe.Event): Promise<boolean> {
  const r = await db.prepare(`INSERT OR IGNORE INTO stripe_events (id, type, received_at) VALUES (?, ?, ?)`).bind(event.id, event.type, now()).run();
  return (r.meta.changes ?? 0) === 0;
}

webhooks.post('/stripe', async (c) => {
  const sig = c.req.header('stripe-signature');
  if (!sig) return c.text('missing signature', 400);
  let event: Stripe.Event;
  try {
    event = await verifyWebhook(stripeFor(c), await c.req.text(), sig, c.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.warn('stripe webhook rejected', String(err));
    return c.text('bad signature', 400);
  }
  if (await seen(c.env.DB, event)) return c.text('duplicate', 200);
  const t = topups(c.env.DB, stripeFor(c));
  const s = () => supporters(c.env.DB, stripeFor(c), c.env);
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object;
      if (isSupporterObject(session.metadata)) await s().completeSession(session.id);
      else if (session.mode === 'setup') await autoTopups(c.env.DB, stripeFor(c)).cardSaved(session.id);
      else {
        const done = await t.fulfill(session.id);
        // Reported here, once per Stripe event, never from the welcome page that also fulfills.
        if (done) {
          const { topup } = done;
          const ga = topup.ga_client_id ? { clientId: topup.ga_client_id, sessionId: topup.ga_session_id } : null;
          // The checkout's browser, which finishes the purchase on the welcome page.
          const meta = { fbp: topup.meta_fbp, fbc: topup.meta_fbc, ip: topup.meta_ip, userAgent: topup.meta_user_agent, url: `https://${c.env.CANONICAL_HOST}/welcome` };
          c.executionCtx.waitUntil(analytics(c.env).purchase(done.account, { transactionId: session.id, cents: done.paidCents, reload: false, firstPayment: done.firstPayment, from: { ga, meta, touch: decodeFirstTouch(topup.first_touch), redditVisitId: topup.reddit_visit_id } }));
        }
      }
      break;
    }
    case 'invoice.paid': {
      const invoice = event.data.object;
      // A supporter renewal buys no credits; the subscription events keep its status.
      if (isSupporterObject(invoice.parent?.subscription_details?.metadata)) break;
      const reload = await t.invoicePaid(invoice);
      const account = reload && (await accounts(c.env.DB).byId(reload.accountId));
      if (reload && account) c.executionCtx.waitUntil(analytics(c.env).purchase(account, { transactionId: invoice.id!, cents: reload.cents, reload: true }));
      break;
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const sub = event.data.object;
      if (isSupporterObject(sub.metadata)) await s().syncSubscription(sub);
      else if (event.type !== 'customer.subscription.created') await t.syncSubscription(sub);
      break;
    }
    case 'payment_intent.succeeded':
    case 'payment_intent.payment_failed':
    case 'payment_intent.canceled':
      await autoTopups(c.env.DB, stripeFor(c)).settle(event.data.object);
      break;
    case 'charge.refunded': {
      const ch = event.data.object;
      if (ch.refunded && typeof ch.payment_intent === 'string') await t.refunded(ch.payment_intent);
      break;
    }
    case 'charge.dispute.funds_withdrawn':
      await t.disputeWithdrew(event.data.object);
      break;
    case 'charge.dispute.funds_reinstated':
      await t.disputeReinstated(event.data.object.id);
      break;
  }
  return c.text('ok', 200);
});

// ---- Telnyx: call progress

interface TelnyxWebhook {
  data?: {
    event_type?: string;
    occurred_at?: string;
    payload?: { call_control_id?: string; call_leg_id?: string; client_state?: string | null; direction?: string; from?: string; to?: string; hangup_cause?: string; sip_hangup_cause?: string; hangup_source?: string; digit?: string; digits?: string; status?: string; result?: string; failure_reason?: string; stream_id?: string };
  };
}

/**
 * How an unanswered call ended. The far end's SIP response comes first: Telnyx reports 486 Busy
 * Here, 603 Decline and 604 Does Not Exist all as hangup_cause 'user_busy', so a line that
 * rejects us before it rings (13 of the 19 "busy" calls in one burst) read as busy, and the agent
 * kept redialing it. 603 is call_rejected and 604 an unallocated number, as below.
 */
export function unansweredStatus(cause: string | undefined, sip?: string): CallStatus {
  switch (sip) {
    case '486':
    case '600':
      return 'busy';
    case '603':
    case '607':
    case '608':
    case '404':
    case '604':
      return 'failed';
  }
  switch (cause) {
    case 'user_busy':
      return 'busy';
    case 'unallocated_number':
    case 'call_rejected':
    case 'destination_out_of_order':
    case 'invalid_number_format':
      return 'failed';
    default:
      return 'no_answer';
  }
}

webhooks.on('POST', ['/telnyx', '/telnyx/messages'], async (c) => {
  const body = await c.req.text();
  const ok = await verifyTelnyxSignature({
    publicKeyB64: c.env.TELNYX_PUBLIC_KEY,
    signatureB64: c.req.header('telnyx-signature-ed25519'),
    timestamp: c.req.header('telnyx-timestamp'),
    body,
  });
  if (!ok) return c.text('bad signature', 400);
  if (c.req.path.endsWith('/messages')) {
    let event;
    try { event = JSON.parse(body); } catch { return c.text('invalid JSON', 400); }
    // A HELP or opt out reply goes to the carrier after the text is stored. Finish it if Telnyx stops waiting.
    await outlive(c.executionCtx, textEvent(c.env, event?.data));
    return c.text('ok');
  }
  const hook = JSON.parse(body) as TelnyxWebhook;
  const type = hook.data?.event_type;
  const p = hook.data?.payload ?? {};
  const origin = new URL(c.req.url).origin;
  const db = calls(c.env.DB);

  if (type === 'call.initiated' && p.direction === 'incoming' && p.call_control_id && p.from && p.to) {
    await answerInbound(c.env, origin, { controlId: p.call_control_id, from: p.from, to: p.to });
    return c.text('ok');
  }

  const state = readClientState(p.client_state);
  const callId = state?.callId ?? (p.call_control_id ? (await db.byControlId(p.call_control_id))?.id : null);
  if (!callId) return c.text('ok'); // not ours, or already gone

  // The person's own phone patched into the call: its events move the call between them and
  // the caller, and never end or bill the call itself. Answering puts them on the call (or leaves
  // a listener listening, until 1); * hands it back, and once they are on, other keys go through to
  // the business (a supervisor leg carries their voice but not their keypad).
  if (state?.personLeg) {
    const session = sessionFor(c.env, callId);
    // Each names its leg, so the session can tell the leg they're on from any other.
    const leg = p.call_control_id;
    if (type === 'call.answered') await session.fetch('https://session/person-answered', { method: 'POST', body: JSON.stringify({ leg }) });
    else if (type === 'call.hangup') await session.fetch('https://session/person-left', { method: 'POST', body: JSON.stringify({ cause: p.hangup_cause ?? null, sip: p.sip_hangup_cause ?? null, leg }) });
    else if (type === 'call.dtmf.received' && p.digit === '*' && leg) await telnyx(c.env).hangup(leg);
    else if (type === 'call.dtmf.received' && p.digit) await session.fetch('https://session/person-key', { method: 'POST', body: JSON.stringify({ digit: p.digit, leg }) });
    return c.text('ok');
  }

  switch (type) {
    case 'call.initiated':
      c.executionCtx.waitUntil(deliverCallWebhooks(c.env, callId));
      break;
    case 'call.answered':
      await db.answered(callId);
      await sessionFor(c.env, callId).fetch('https://session/answered', { method: 'POST' });
      c.executionCtx.waitUntil(deliverCallWebhooks(c.env, callId));
      break;
    case 'call.hangup': {
      const row = await db.byId(callId);
      const status: CallStatus = row?.answered_at ? 'completed' : unansweredStatus(p.hangup_cause, p.sip_hangup_cause);
      await db.finish(callId, { status, hangupCause: p.hangup_cause ?? null, sipHangupCause: p.sip_hangup_cause ?? null, hangupSource: p.hangup_source ?? null, pricePerMinuteCents: row ? callPrice(c.env, row) : pricePerMinute(c.env) });
      // Returns once the session has written the final transcript.
      await sessionFor(c.env, callId).fetch('https://session/ended', { method: 'POST' });
      // Store provider identity only after the voice session has ended. Person legs
      // returned above, and this separate table is never consumed by voice code.
      if (p.call_control_id && p.call_leg_id) {
        await c.env.DB.prepare(`INSERT OR IGNORE INTO call_provider_legs (call_control_id, call_leg_id)
          SELECT telnyx_call_control_id, ? FROM calls WHERE id = ? AND telnyx_call_control_id = ?`)
          .bind(p.call_leg_id, callId, p.call_control_id).run();
      }
      c.executionCtx.waitUntil(deliverCallWebhooks(c.env, callId));
      if (row?.answered_at) c.executionCtx.waitUntil(writeRecap(c.env, callId).then(() => deliverCallWebhooks(c.env, callId)));
      c.executionCtx.waitUntil(reportCallEnded(c.env, callId));
      break;
    }
    case 'call.machine.premium.detection.ended':
    case 'call.machine.premium.greeting.ended':
    case 'call.machine.premium.call_screening.detected': {
      const event = machineEventOf(type, p.result);
      if (event) await sessionFor(c.env, callId).fetch('https://session/machine', { method: 'POST', body: JSON.stringify({ event, occurredAt: hook.data?.occurred_at }) });
      break;
    }
    case 'streaming.failed':
      // The reason, not the raw body: 500 characters of the body ended just before failure_reason.
      console.warn('telnyx media stream failed', callId, p.failure_reason ?? 'no reason given', `leg ${p.call_leg_id ?? '?'} stream ${p.stream_id ?? '?'}`);
      await sessionFor(c.env, callId).fetch('https://session/stream-failed', { method: 'POST' });
      break;
    case 'streaming.stopped':
      // A reattach asks for the call's new stream only once its stopped one is reported gone (session.ts untilStreamStopped).
      await sessionFor(c.env, callId).fetch('https://session/stream-stopped', { method: 'POST' });
      break;
  }
  return c.text('ok');
});
