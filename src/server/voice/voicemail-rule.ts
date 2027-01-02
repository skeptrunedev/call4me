/**
 * Whether a call's task forbids leaving a voicemail, or giving a callback number on one, read once
 * while the phone rings so the session can keep to it by itself: it hangs up at the greeting
 * (session.ts keepToVoicemailRule), or never asks the caller for the number (voicemailMessage).
 *
 * The voice model has the rule in its instructions and still spoke a message on 3 of 15 such calls
 * in three days ("Do not leave a voicemail", call_8tq27z81zyrhjspp, Jan 1, 2027).
 */

/** Words about leaving a message near a "no": read loosely, since it only decides whether the model below is asked. */
const MENTIONS = /\b(?:no|not|never|without|hang up|don.?t|avoid|skip|sin|nunca|sans|pas|jamais|kein\w*|nicht|ohne|senza|non|n[aã]o|sem)\b[^\n]{0,80}(?:voice ?-?mail|messag|mensa[jg]e|nachricht|mailbox|buz[oó]n|r[eé]pondeur|segreteria|answering machine)|(?:voice ?-?mail|answering machine|mailbox|buz[oó]n|r[eé]pondeur|segreteria)[^\n]{0,40}\b(?:hang up|end the call|no|don.?t|not)\b/i;

/** The same for a phone number, and for a message that is to hold nothing else. */
const LIMITS = /\b(?:no|not|never|without|don.?t|avoid|sin|nunca|sans|pas|jamais|kein\w*|nicht|ohne|senza|non|n[aã]o|sem)\b[^\n]{0,80}(?:number|phone|call ?-?backs?|contact (?:info|detail)|n[uú]mero|tel[eé]fono|telefone|num[eé]ro|t[eé]l[eé]phone|nummer|numero|telefon|(?:add|other|extra|additional|more|anything|any) (?:\w+ ){0,3}(?:else|messages?|details?|info\w*))|\bnothing (?:else|more)\b|\bonly (?:say|message|tell|leave)\b|\b(?:say|leave|tell|deliver)\b[^\n.]{0,30}\bonly\b/i;

/** The task's text when it may forbid a voicemail or a number on one, else null. */
export function voicemailRuleText(...task: string[]): string | null {
  const text = task.filter(Boolean).join('\n\n');
  return MENTIONS.test(text) || LIMITS.test(text) ? text : null;
}

const SCHEMA = { type: 'object', properties: { forbids_any_voicemail: { type: 'boolean' }, forbids_callback_number: { type: 'boolean' } }, required: ['forbids_any_voicemail', 'forbids_callback_number'], additionalProperties: false } as const;

export async function readVoicemailRules(env: { OPENAI_API_KEY: string; BACK_OFFICE_MODEL?: string }, task: string): Promise<{ noMessage: boolean; noNumber: boolean }> {
  const res = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: env.BACK_OFFICE_MODEL || 'gpt-5.5',
      reasoning: { effort: 'low' },
      store: false,
      instructions:
        "You read the task of a phone call an assistant is about to place. If the call reaches a voicemail or an answering machine, what does the task forbid there? forbids_any_voicemail: leaving any message. true only for a plain ban that covers this call's voicemail (\"do not leave a voicemail\", \"hang up if it goes to voicemail\"). false when a message is allowed in some case or with limits: on what it may say, on who it may be left with, only after or unless something happens, or when it says nothing about it. forbids_callback_number: saying a phone number to call back in that message. true when the task says not to give a phone or callback number, says not to ask for a callback, gives the exact words to leave with no number in them, or says to add nothing beyond the one message it gives. false when it asks for a callback, says nothing about it, or limits only other things, such as a name, an account number or a card number.",
      input: task,
      text: { format: { type: 'json_schema', name: 'voicemail_rule', strict: true, schema: SCHEMA } },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`voicemail rule: openai ${res.status}`);
  const body = (await res.json()) as { output: { type: string; content?: { type: string; text?: string }[] }[] };
  const text = body.output.find((o) => o.type === 'message')?.content?.find((c) => c.type === 'output_text')?.text;
  if (!text) throw new Error('voicemail rule: no output text');
  const read = JSON.parse(text) as { forbids_any_voicemail: boolean; forbids_callback_number: boolean };
  return { noMessage: read.forbids_any_voicemail, noNumber: read.forbids_callback_number };
}
