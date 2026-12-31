/**
 * Open/click tracking for lifecycle emails (drip, low balance, low credits, incoming calls).
 * Tokens are HMAC-signed per account and campaign; a click token also carries its target URL so
 * the redirect can't be turned into an open redirect. The pixel and redirect record first-party
 * analytics_events rows.
 */
import { hmacHex, safeEqual } from './keys';

export interface EmailTokenPayload {
  a: string;
  c: string;
  u?: string;
}

const encode = (value: string) => {
  let bin = '';
  for (const byte of new TextEncoder().encode(value)) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const decode = (value: string) => {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const bin = atob(padded);
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};

export async function signEmailToken(secret: string, payload: EmailTokenPayload): Promise<string> {
  const body = encode(JSON.stringify(payload));
  return `${body}.${(await hmacHex(secret, `email:${body}`)).slice(0, 32)}`;
}

export async function verifyEmailToken(secret: string, token: string): Promise<EmailTokenPayload | null> {
  const cut = token.lastIndexOf('.');
  if (cut <= 0) return null;
  const body = token.slice(0, cut);
  const sig = token.slice(cut + 1);
  if (!safeEqual(sig, (await hmacHex(secret, `email:${body}`)).slice(0, 32))) return null;
  try {
    const payload = JSON.parse(decode(body)) as Partial<EmailTokenPayload>;
    if (typeof payload.a !== 'string' || typeof payload.c !== 'string') return null;
    if (payload.u !== undefined && typeof payload.u !== 'string') return null;
    return { a: payload.a, c: payload.c, ...(payload.u ? { u: payload.u } : {}) };
  } catch {
    return null;
  }
}

const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Wrap every http(s) link and append a 1x1 open pixel. Text versions are left untouched. */
export async function trackEmailHtml(html: string, opts: { origin: string; secret: string; accountId: string; campaign: string }): Promise<string> {
  const base = opts.origin.replace(/\/$/, '');
  const hrefs = [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
  let out = html;
  for (const href of new Set(hrefs)) {
    const target = href.replace(/&amp;/g, '&');
    const token = await signEmailToken(opts.secret, { a: opts.accountId, c: opts.campaign, u: target });
    out = out.split(`href="${href}"`).join(`href="${base}/e/c/${token}"`);
  }
  const openToken = await signEmailToken(opts.secret, { a: opts.accountId, c: opts.campaign });
  return `${out}\n<img src="${escAttr(`${base}/e/o/${openToken}.gif`)}" width="1" height="1" alt="" style="display:none" />`;
}
