import { field } from './context';
import { hmacHex, safeEqual } from './keys';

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
    to: field(form, 'to', Infinity),
    business: field(form, 'business', Infinity),
    goal: field(form, 'goal', Infinity),
    category: field(form, 'category', Infinity),
    details: field(form, 'details', Infinity),
    facts: field(form, 'facts', Infinity),
    flexibility: field(form, 'flexibility', Infinity),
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

/** A signed, expiring call request a browser (or Instinct) can open as a link. */
export async function signCallLink(secret: string, accountId: string, raw: Record<string, unknown>, ttlSeconds = 900): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = Date.now() + ttlSeconds * 1000;
  const payload = btoa(JSON.stringify({ a: accountId, p: raw, e: expiresAt })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sig = await hmacHex(secret, `call-link:${payload}`);
  return { token: `${payload}.${sig}`, expiresAt };
}

export async function verifyCallLink(secret: string, token: string): Promise<{ accountId: string; raw: Record<string, unknown>; expiresAt: number } | null> {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const want = await hmacHex(secret, `call-link:${payload}`);
  if (!safeEqual(sig, want)) return null;
  try {
    const decoded = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { a?: unknown; p?: unknown; e?: unknown };
    if (typeof decoded.a !== 'string' || typeof decoded.e !== 'number' || decoded.e < Date.now() || !decoded.p || typeof decoded.p !== 'object' || Array.isArray(decoded.p)) return null;
    return { accountId: decoded.a, raw: decoded.p as Record<string, unknown>, expiresAt: decoded.e };
  } catch {
    return null;
  }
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
