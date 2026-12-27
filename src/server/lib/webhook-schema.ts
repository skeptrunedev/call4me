import { z } from 'zod';
import { callOutput } from './call-schema';

export const webhooksPath = '/api/webhooks';
export const webhookPath = '/api/webhooks/{webhook_id}';
export const MAX_WEBHOOKS = 5;

export const callEvents = {
  'call.created': 'an incoming or outgoing call is added to your account',
  'call.dialing': 'an outgoing call starts dialing',
  'call.answered': 'the line picks up',
  'call.question': 'the caller asks you a question',
  'call.completed': 'a connected call ends normally',
  'call.no_answer': 'the call ends without an answer',
  'call.busy': 'the line is busy',
  'call.failed': 'the call fails',
  'call.outcome_ready': 'the written recap is ready',
} as const;
export type CallEvent = keyof typeof callEvents;
export const eventNames = Object.keys(callEvents) as CallEvent[];
const event = z.enum(eventNames);
const events = z.array(event).min(1).max(eventNames.length).refine((a) => new Set(a).size === a.length);

/** Only send to public DNS names over standard HTTPS. Workers' public fetch
 * enforces public address routing at connection time. Never follow redirects. */
export function webhookUrl(value: string): string | null {
  if (!/^https:\/\//i.test(value) || value.length > 2048 || /[\s\\#]/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.port || url.username || url.password || url.href.length > 2048) return null;
  const host = url.hostname;
  if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(host)) return null;
  if (/\.(localhost|local|internal|home|lan|arpa|onion)$/.test(host)) return null;
  return url.href;
}

export const webhookEventsInput = z.strictObject({ events });
export const webhookInput = webhookEventsInput.extend({
  url: z.string().trim().max(2048).refine((s) => webhookUrl(s) !== null).describe('Public HTTPS URL on port 443. Redirects are refused.'),
});
export const webhookOutput = z.looseObject({
  id: z.string(),
  url: z.string().nullable().describe('Null if the saved destination became unreadable. Remove that endpoint and add it again.'),
  events,
  last_attempt: z.looseObject({
    at: z.string(),
    event: z.string(),
    status: z.number().nullable().describe('HTTP status, or null if the endpoint did not respond.'),
    retry_at: z.string().nullable(),
  }).nullable(),
});
export const webhookCreated = webhookOutput.extend({ signing_secret: z.string() });
export type Webhook = z.infer<typeof webhookOutput>;
export const webhookPayload = z.looseObject({
  id: z.string().describe('Unique per delivery, unchanged on retry.'),
  type: event,
  occurred_at: z.string(),
  call_id: z.string(),
  direction: callOutput.shape.direction,
  status: callOutput.shape.status,
  question_id: z.string().optional().describe('Only on call.question.'),
});
