import { field } from './context';

export interface CallFormDraft {
  to?: string;
  business?: string;
  goal?: string;
  category?: string;
  details?: string;
  facts?: string;
  flexibility?: string;
}

/** The call form's fields, shared by the account page and call4me for Instinct. */
export function callFormDraft(form: FormData): CallFormDraft {
  return {
    to: field(form, 'to', 40),
    business: field(form, 'business', 120),
    goal: field(form, 'goal', 1500),
    category: field(form, 'category', 40),
    details: field(form, 'details', 4000),
    facts: field(form, 'facts', 3000),
    flexibility: field(form, 'flexibility', 1500),
  };
}

/** "key: value" lines or a JSON object, the two shapes a browser agent can write in the details box. */
export function parseCallDetails(text: string): { value?: Record<string, string>; error?: string } {
  const t = text.trim();
  if (!t) return {};
  if (t.startsWith('{')) {
    try {
      const parsed = JSON.parse(t) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) out[k] = Array.isArray(v) ? v.join('\n') : String(v);
        return { value: out };
      }
    } catch {
      return { error: 'details is not a valid JSON object' };
    }
    return { error: 'details is not a valid JSON object' };
  }
  const out: Record<string, string> = {};
  for (const line of t.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    const i = s.search(/[:=]/);
    if (i <= 0) return { error: `details line needs "key: value": ${s.slice(0, 80)}` };
    out[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  }
  return { value: out };
}

export function callInputFromDraft(draft: CallFormDraft): { raw?: Record<string, unknown>; error?: string } {
  const details = parseCallDetails(draft.details ?? '');
  if (details.error) return { error: details.error };
  return {
    raw: {
      to: draft.to,
      business: draft.business,
      goal: draft.goal,
      category: draft.category,
      ...(details.value && Object.keys(details.value).length ? { details: details.value } : {}),
      ...(draft.facts ? { facts: draft.facts } : {}),
      ...(draft.flexibility ? { flexibility: draft.flexibility } : {}),
    },
  };
}
