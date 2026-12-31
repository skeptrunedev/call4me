import { z } from 'zod';
import { LIMITS } from '../services/calls';
import { VOICES } from '../voice/voices';
import { catalog, PROFILE_FIELDS, type Surface } from '../services/intake';

/** Shared by the MCP call tools, the /api/calls routes and the OpenAPI document. */

/**
 * Text the caller works from, any length on the general server and the REST API: Soma Insurance's
 * agent briefs its calls in full and was refused on goal, facts, flexibility and details.questions
 * in turn (Nov 27-30, 2026), each time only for running past a cap. The directory servers keep the
 * caps their listings were reviewed with.
 */
function textInput(max: number, agents: boolean) {
  return agents ? z.string() : z.string().max(max);
}

/**
 * Text the caller works from that an agent may send as a list of lines: one on the REST API sent
 * facts and details.questions as arrays (Nov 25, 2026), and Soma Insurance's flexibility (Dec 1),
 * and had each of those calls refused over the shape alone. The general server and the REST API take a list and join it one item per line; the
 * directory servers keep the plain string their listings were reviewed with.
 */
function linesInput(max: number, agents: boolean) {
  const text = textInput(max, agents);
  return agents ? z.union([text, z.array(z.string())]).transform((v) => (Array.isArray(v) ? v.join('\n') : v)).pipe(text) : text;
}

/** What a call needs, for placing it now or scheduling it. */
export function placeCallInput(surface: Surface, announceAi = false) {
  const agents = surface === 'agents';
  const health = surface !== 'chatgpt';
  return z.object({
    to: z.string().min(3).max(40).describe('the number to call, e.g. "+14155550123", "(415) 555-0123", or abroad with its country code, e.g. "+31 20 123 4567"'),
    business: z.string().min(1).max(120).describe('who you are calling, as a person would say it: "Nopa", "Dr. Chen\'s office", "Toyota of Berkeley service"'),
    goal: textInput(1500, agents).min(5).describe('what the call should achieve, in plain words: "Book a table for 4 tomorrow (Sat Oct 3) around 7pm under Khami."'),
    category: z.enum(catalog(surface).slugs).describe('the kind of call; decides what must be known first (see call4me_get_requirements)'),
    details: z.record(z.string(), linesInput(1000, agents)).optional().describe(`answers to the category's fields by key${agents ? ' (a list is joined one item per line)' : ''}, e.g. ${health ? '{"reason":"annual physical","patient_status":"existing","availability":"weekday mornings next week"}' : '{"party_size":"4","date":"Sat Oct 3","time_window":"7pm, anything 6:30-8"}'}. Profile fields (${health ? 'name, DOB, phone, insurance' : 'name, phone, address'}...) are filled from the saved profile only when the call is for the profile's owner; for anyone else (on_behalf_of is another name) pass all of their details here, since the owner's are never used.`),
    on_behalf_of: z.string().min(1).max(80).optional().describe('who the call is for, as the caller should say it (default: the profile\'s full_name). The caller calls FOR this person; it never claims to be them.'),
    facts: linesInput(3000, agents).optional().describe(`anything else the caller may share beyond the category's fields, one per line${agents ? ' or as a list' : ''}`),
    flexibility: linesInput(1500, agents).optional().describe(`what the caller may accept without asking: "any time 6:30-8pm", "a different day this week is fine", "up to $300"${agents ? ', one per line or as a list' : ''}. Anything outside this becomes a question to you.`),
    timezone: z.string().max(60).optional().describe('IANA time zone of the business, e.g. "America/Los_Angeles", so "tomorrow" is unambiguous'),
    connect_when: z.string().max(300).optional().describe('when to ring the user and patch them into the call without being asked, e.g. "as soon as a person picks up" (skip the hold) or "if they need to speak to me". Rings connect_number when given, else their own phone: details.phone when given, else the one in their profile; a call with none of these is refused. The caller goes quiet while they are on, and takes over again when they press * or hang up.'),
    listen_in: z.boolean().optional().describe('ring the user as soon as the business answers so they can listen in: nobody on the call hears them and the caller keeps working. They press 1 anytime to join (the caller then goes quiet until they leave), or hang up to stop listening. Rings connect_number when given, else their own phone: details.phone when given, else the one in their profile; a call with none of these is refused.'),
    connect_number: z.string().max(40).optional().describe('a phone to ring instead of the user\'s own whenever someone joins this call, e.g. a colleague who handles it: "(415) 555-0123". It is rung for connect_when, listen_in, the business insisting on a person (on this call, or when it calls back about it), and call4me_connect_me without phone. Pass connect_name with it.'),
    connect_name: z.string().min(1).max(80).optional().describe('who answers connect_number, as the caller should say it, e.g. "Sam Lee": the caller tells the business who is joining (default: on_behalf_of). Only with connect_number.'),
    max_minutes: z.number().int().min(1).max(LIMITS.maxMinutes).optional().describe(`optional planned length of the answered call, including phone menus; not a hard stop or a spending limit, since a call on hold or mid-conversation at it keeps going (below). Defaults to ${LIMITS.defaultMinutes} minutes, or less if the available balance cannot cover it. Only credits for that cap are held. A call still on hold when it reaches the cap keeps waiting: call4me holds ${LIMITS.holdExtensionMinutes} more minutes of credits at a time while the balance covers them, up to ${LIMITS.maxMinutes / 60} hours. One still mid-conversation at the cap gets ${LIMITS.talkExtensionMinutes} more minutes at a time to finish instead of hanging up. Set a shorter length to leave more credits free for other calls`),
    wait_for_person_seconds: z.number().int().min(10).max(LIMITS.maxMinutes * 60).optional().describe('hang up if no person has come on the line this many seconds after the call is answered, e.g. 60. Phone menus, call screeners, recordings, hold music and voicemail are not a person. Pass it whenever the user says to hang up if nobody answers within some time, or not to wait on hold: the caller keeps no time, so a limit written only into goal or flexibility is not kept. Default: no such limit; a call on hold keeps waiting (see max_minutes)'),
    voice: z.enum(VOICES).optional().describe("caller voice for this call only (default: the profile's voice, else marin); hear each at https://call4.me/voices"),
    accent: z.string().max(40).optional().describe('an accent or dialect the caller speaks with for this call only, e.g. "Austrian German" for a call in Vienna (default: the profile\'s accent, else its voice\'s own)'),
    caller_name: z.string().max(30).optional().describe('a first name the caller introduces itself with, e.g. "Jordan", for this call only (default: the profile\'s assistant_name, else none: just "<user>\'s assistant"). Put the caller\'s name and company here, never in the goal: the caller\'s identity comes only from these fields.'),
    calling_as: z.string().min(1).max(80).optional().describe('a company the caller calls from, e.g. "Acme": it introduces itself as "Jordan from Acme" (or "calling from Acme" without caller_name) instead of "<user>\'s assistant", and callbacks to the number it called from answer as that company. Calling for several companies: pass the company on every call and give each one its own number (from), so callbacks reach the right identity.'),
    callback_number: z.string().max(40).optional().describe('the number the caller gives for call-backs and on voicemail, when the user wants callbacks to ring a phone of theirs (e.g. "(415) 555-0123"). Default: the number the call comes from, so a call4me number answers the callback and finishes the task. A callback to callback_number goes straight to that phone instead, and call4me never hears it. Phone numbers in details or facts are only for finding or verifying an account, never given as the callback.'),
    announce_ai: z.boolean().optional().describe(announceAi
      ? 'Always true on this server: when a person picks up, the caller opens by saying an AI assistant is calling for the user and that the call is recorded, asks if that is okay, then gets to the task; if they would rather not talk to an AI or be recorded, it thanks them and hangs up. The server forces every call to open with this announcement.'
      : 'true: when a person picks up, the caller first says it is an AI assistant and that the call is recorded and asks if that is okay, then gets to the task; if they would rather not, it thanks them and hangs up. Use it when the user wants that said up front, e.g. outreach to businesses that are not expecting the call. Default: it says so only when asked, and never denies it.'),
    zero_data_retention: z.boolean().optional().describe('zero data retention for this call only (default: the account\'s setting, from its account page). true: billed at 1.5x, and an hour after it ends call4me deletes its brief, transcript, outcome and recording, so collect the result before then; a callback about this task is treated the same. false: kept as usual, even when the account has zero data retention on.'),
    from: z.string().max(40).optional().describe(`the phone number to call from, in E.164 like +14155550123 (not a place): one of the account's numbers from call4me_list_numbers (default: a call4me number in the callee's country, else the user's own verified number there)${agents ? '. May be one of the user\'s own verified numbers (call4me_verify_number): the business sees it and calls back the user directly. A carrier may still refuse an own number as caller ID on some international calls' : ''}`),
  });
}

/**
 * POST /api/x402/calls: a call paid for up front in USDC, by an agent with a wallet and no
 * call4me account. The payment buys max_minutes at the destination's per-minute price.
 */
export const x402CallsPath = '/api/x402/calls';
export const X402_CALL_MINUTES = { default: 10, max: 60 };
// Paid for up front at the standard price, so zero data retention (1.5x) is not offered there.
export const x402CallInput = placeCallInput('agents').omit({ zero_data_retention: true }).extend({
  max_minutes: z
    .number()
    .int()
    .min(1)
    .max(X402_CALL_MINUTES.max)
    .optional()
    .describe(`the most minutes the answered call may run, including phone menus (default ${X402_CALL_MINUTES.default}); the payment is this many minutes at the destination's per-minute price. Minutes the call does not use stay as credits on the paying wallet's call4me account`),
});

export const callAtInput = z.string().min(10).max(40).describe('when to dial: the business\'s local time like "2026-10-05T09:15" together with timezone, or an ISO time with its offset like "2026-10-05T09:15:00-07:00". The time the user asked for. Up to 60 days ahead; dials within a minute of it.');

export const scheduleCallInput = (surface: Surface) => placeCallInput(surface).extend({ call_at: callAtInput });

export const callIdArg = z.string().min(1).max(40).describe('the call id from call4me_place_call, e.g. "call_ab12..."');
export const followedIdArg = z.string().min(1).max(40).describe('the call id from call4me_place_call ("call_ab12..."), or the scheduled id from call4me_schedule_call ("sched_ab12...")');
export const scheduledIdArg = z.string().min(1).max(40).describe('the id from call4me_schedule_call, e.g. "sched_ab12..."');
export const waitSecondsInput = z.number().int().min(0).max(50).default(0).describe('wait up to this long for the call to finish or ask a question');
/** How many calls a list returns: any number on the general server and the REST API (Soma Insurance's agent asked for more than 50 three times), up to 50 on the directory servers. */
export function listLimitInput(surface: Surface) {
  return surface === 'agents'
    ? z.number().int().min(1).default(10).describe('how many calls (default 10); or page back with before')
    : z.number().int().min(1).max(50).default(10).describe('how many calls, 1 to 50; for more, page back with before');
}
export const listBeforeInput = z.string().min(1).max(40).optional().describe('a call id: list the calls placed before it. Pass next_before from the previous page to see older calls');

export const connectInput = z.object({
  phone: z.string().max(40).optional().describe('a different number to ring, e.g. "(415) 555-0123"'),
  mode: z.enum(['join', 'listen']).default('join').describe('"join" (default): they are on the call as soon as they answer, and the caller goes quiet until they press * or hang up. "listen": they listen in while the caller keeps working, and can press 1 anytime to join'),
});

export const answerInput = z.object({
  question_id: z.string().min(1).max(40),
  answer: z.string().min(1).max(1000).describe('e.g. "Yes, 8:15 works." or "The reservation is under Khami."'),
});

export const steerInput = z.object({
  message: z.string().min(1).max(1000).describe('what the caller should know or do from now on, e.g. "Tuesday no longer works, only Wednesday." or "Also ask whether they validate parking."'),
});

export const profileInput = (surface: Surface) =>
  z.object(Object.fromEntries(catalog(surface).profileKeys.map((k) => [k, z.string().max(500).optional().describe(PROFILE_FIELDS[k].label)])));

export const balancePath = '/api/balance';
export const requirementsPath = '/api/requirements';
export const categoryRequirementsPath = '/api/requirements/{category}';
export const profilePath = '/api/profile';
export const callsPath = '/api/calls';
export const callPath = '/api/calls/{call_id}';
export const callAnswerPath = '/api/calls/{call_id}/answer';
export const callConnectPath = '/api/calls/{call_id}/connect';
export const callHangUpPath = '/api/calls/{call_id}/hang-up';
export const callSteerPath = '/api/calls/{call_id}/steer';
export const scheduledCallsPath = '/api/scheduled-calls';
export const scheduledCallPath = '/api/scheduled-calls/{scheduled_id}';

// Output shapes are loose, like the number outputs: a field added later must not break a client.
const outcome = z.looseObject({
  result: z.string().describe('done, partial, not_possible, voicemail (left a message, or reached one on a task that says not to leave one) or call_back_later'),
  summary: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const callOutput = z.looseObject({
  id: z.string(),
  status: z.enum(['queued', 'dialing', 'in_progress', 'completed', 'no_answer', 'busy', 'failed', 'canceled']),
  finished: z.boolean().describe('true once the call ended and its recap is written; poll until then'),
  direction: z.enum(['outbound', 'inbound']),
  business: z.string(),
  number: z.string().describe('the business\'s number, formatted to read (US: "(617) 349-3481")'),
  number_e164: z.string().optional().describe('the business\'s number in E.164, like +16173493481'),
  calling_number: z.string().nullable().describe('the call4me number that rings the user when they join'),
  calling_number_e164: z.string().nullable().optional().describe('calling_number in E.164'),
  own_number: z.string().nullable().optional().describe('the user\'s own verified number the business saw as caller ID, when the call went out from it (from on place_call)'),
  goal: z.string().nullable(),
  outcome: outcome.nullable(),
  callback_for: z.string().nullable().optional().describe('inbound only: the id of the outbound call whose unfinished task this callback from the business picked up'),
  callbacks: z.array(z.looseObject({ id: z.string(), created_at: z.string(), outcome: outcome.nullable() })).optional().describe('calls back from the business that picked up this call\'s task'),
  open_questions: z.array(z.looseObject({ id: z.string(), question: z.string() })).describe('the business is waiting on the line: answer right away'),
  answered_questions: z.array(z.looseObject({ id: z.string(), question: z.string(), answer: z.string() })).describe('to correct an answer while the call is live (a newer code), answer its id again'),
  credit_minutes_left: z.number().int().nullable().describe('when following a live call: about how many more minutes the account\'s credits pay for, once that is 5 or fewer; then the call ends, even mid-conversation. Tell the user now and have them add credits. Null otherwise'),
  talk_minutes: z.number().int(),
  cost: z.string(),
  cost_cents: z.number().int().describe('billed so far, in US cents; final once finished'),
  hangup_cause: z.string().nullable().optional().describe('the carrier\'s hangup cause once the call ended, e.g. normal_clearing or user_busy'),
  ended: z.string().nullable().describe('who ended the call and why'),
  error: z.string().nullable(),
  zero_data_retention: z.boolean().optional().describe('this call has zero data retention (the account\'s setting, or set for this call): its brief, transcript, outcome and recording are deleted an hour after it ends'),
  content_deleted: z.boolean().optional().describe('the call ended more than an hour ago with zero data retention on: its brief, business name, goal, transcript, outcome and recording are gone; the numbers, times, length and cost remain'),
  created_at: z.string(),
  transcript: z.array(z.string()).optional(),
});

export const scheduledOutput = z.looseObject({
  id: z.string(),
  status: z.enum(['pending', 'dialing', 'placed', 'failed', 'canceled']),
  business: z.string(),
  number: z.string(),
  call_at: z.string(),
  call_id: z.string().nullable().describe('the call it became, once dialed'),
});

export const balanceOutput = z.looseObject({
  balance: z.string(),
  balance_cents: z.number().int(),
  price_per_minute: z.string(),
  price_per_minute_by_country: z.record(z.string(), z.string()).describe('countries whose calls cost more than price_per_minute from the free US number: the price to a mobile there, and to a landline unless landline_price_per_minute_by_country lists one. VoIP and other non-geographic numbers can cost more; calls from a number held in the country, or from a European number to Europe, often cost less. A call\'s own price is in its place_call result'),
  landline_price_per_minute_by_country: z.record(z.string(), z.string()).optional().describe('where a landline costs less than the price_per_minute_by_country price'),
  minutes_left: z.number().int().nullable().describe('null when the account has no credit limit (unlimited)'),
  unlimited: z.boolean().optional().describe('true when calls on this account are never held back for credits'),
  zero_data_retention: z.boolean().optional().describe('true when zero data retention is on for the account: prices above are already 1.5x, and each call\'s content is deleted an hour after it ends. A single call can still set its own (zero_data_retention on call4me_place_call)'),
  answers_incoming_calls: z.boolean().optional().describe('false when the user turned off incoming calls on their account page: calls to the account\'s numbers get a busy signal, so businesses can\'t call back on them'),
  phone_number: z.string().nullable(),
  numbers: z.array(z.looseObject({ number: z.string(), e164: z.string() })),
});

export const requirementsOutput = z.looseObject({
  category: z.string(),
  name: z.string(),
  fields: z.array(z.looseObject({ key: z.string(), label: z.string(), required: z.boolean(), ask: z.string(), from_profile: z.string().nullable(), known: z.boolean() })),
});

export const categoriesOutput = z.looseObject({ categories: z.array(z.looseObject({ slug: z.string(), name: z.string(), examples: z.string() })) });
export const profileOutput = z.looseObject({ profile: z.record(z.string(), z.string()), missing: z.array(z.string()).optional() });
export const callActionOutput = z.looseObject({ call_id: z.string(), message: z.string() });
