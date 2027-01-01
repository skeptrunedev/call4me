/**
 * Whether a call's task forbids leaving a voicemail, read once while the phone rings so the session
 * can keep to it at the greeting by itself (session.ts keepToVoicemailRule).
 *
 * The voice model has the rule in its instructions and still spoke a message on 3 of 15 such calls
 * in three days ("Do not leave a voicemail", call_8tq27z81zyrhjspp, Jan 1, 2027).
 */

/** Words about leaving a message near a "no": read loosely, since it only decides whether the model below is asked. */
const MENTIONS = /\b(?:no|not|never|without|hang up|don.?t|avoid|skip|sin|nunca|sans|pas|jamais|kein\w*|nicht|ohne|senza|non|n[aã]o|sem)\b[^\n]{0,80}(?:voice ?-?mail|messag|mensa[jg]e|nachricht|mailbox|buz[oó]n|r[eé]pondeur|segreteria|answering machine)|(?:voice ?-?mail|answering machine|mailbox|buz[oó]n|r[eé]pondeur|segreteria)[^\n]{0,40}\b(?:hang up|end the call|no|don.?t|not)\b/i;

/** The task's text when it may forbid a voicemail, else null. */
export function voicemailRuleText(...task: string[]): string | null {
  const text = task.filter(Boolean).join('\n\n');
  return MENTIONS.test(text) ? text : null;
}

const SCHEMA = { type: 'object', properties: { forbids_any_voicemail: { type: 'boolean' } }, required: ['forbids_any_voicemail'], additionalProperties: false } as const;

export async function forbidsVoicemail(env: { OPENAI_API_KEY: string; BACK_OFFICE_MODEL?: string }, task: string): Promise<boolean> {
  const res = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: env.BACK_OFFICE_MODEL || 'gpt-5.5',
      reasoning: { effort: 'low' },
      store: false,
      instructions:
        "You read the task of a phone call an assistant is about to place. If the call reaches a voicemail or an answering machine, does the task forbid leaving any message there? true only for a plain ban that covers this call's voicemail (\"do not leave a voicemail\", \"hang up if it goes to voicemail\"). false when a message is allowed in some case or with limits: on what it may say, on who it may be left with, only after or unless something happens, or when it says nothing about it.",
      input: task,
      text: { format: { type: 'json_schema', name: 'voicemail_rule', strict: true, schema: SCHEMA } },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`voicemail rule: openai ${res.status}`);
  const body = (await res.json()) as { output: { type: string; content?: { type: string; text?: string }[] }[] };
  const text = body.output.find((o) => o.type === 'message')?.content?.find((c) => c.type === 'output_text')?.text;
  if (!text) throw new Error('voicemail rule: no output text');
  return (JSON.parse(text) as { forbids_any_voicemail: boolean }).forbids_any_voicemail;
}
