import { findPhoneNumbersInText, parsePhoneNumberFromString, type NumberType } from 'libphonenumber-js/max';

/**
 * Which numbers call4me will dial. At home: US and Canadian numbers (+1), never emergency or N11
 * service codes, never premium-rate 900/976. Abroad, the Caribbean and Atlantic +1 countries
 * included (they bill as international, at their own price: lib/rates.ts): valid landline, mobile
 * and toll-free numbers, never premium-rate or shared-cost ones. Which countries call4me calls at
 * all is services/numbers.ts CALLABLE, not here.
 */

/** NANP area codes that belong to countries other than the US and Canada. */
const FOREIGN_NANP = new Set([
  '242', '246', '264', '268', '284', '345', '441', '473', '649', '658', '664', '721', '758', '767', '784', '809', '829', '849', '868', '869', '876',
]);
/** The +1 countries whose numbers call4me dials as home numbers: every +1 country outside FOREIGN_NANP. */
export const HOME_COUNTRIES: ReadonlySet<string> = new Set(['US', 'CA', 'PR', 'VI', 'GU', 'AS', 'MP']);
const PREMIUM = new Set(['900', '976']);
/**
 * Toll-free area codes. Their exchanges may be N11 (1-800-411-xxxx is a real number, and businesses
 * use them): only a geographic exchange of 211-911 is a service code, never issued to anyone.
 */
const TOLL_FREE = new Set(['800', '833', '844', '855', '866', '877', '888']);
/** Number types that cost the caller extra or reach no business. */
const UNCALLABLE: Set<NumberType> = new Set(['PREMIUM_RATE', 'SHARED_COST', 'PERSONAL_NUMBER', 'PAGER', 'VOICEMAIL']);
/**
 * Banks and big companies abroad often publish only a shared-cost line (Australia's 13 and 1300,
 * France's 08), so the refusal points the agent to the number they list for callers overseas.
 */
const SHARED_COST_REFUSAL = "shared-cost numbers cannot be called: call the business's regular landline, or the number it lists for calling from overseas";

/** `country` is ISO 3166-1 alpha-2; `home` marks the +1 numbers every account may call. */
export type PhoneCheck = { ok: true; e164: string; country: string; home: boolean } | { ok: false; reason: string };

/** Accepts "+1 (415) 555-0123", "415.555.0123", "14155550123", "+44 20 7946 0958", "0044 20 7946 0958". */
export function checkDialable(input: string): PhoneCheck {
  const trimmed = input.trim();
  return /^(\+|00)(?!1)/.test(trimmed) ? checkAbroad(trimmed.replace(/^00/, '+')) : checkHome(trimmed);
}

function checkHome(trimmed: string): PhoneCheck {
  let digits = trimmed.replace(/[^\d]/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  // The agent is told what to do instead: jesseunderhill1998's was refused an N11 code (Nov 23) and placed nothing after.
  if (digits === '911') return { ok: false, reason: 'emergency numbers cannot be called: if this is an emergency, tell the user to dial 911 themselves now' };
  if (digits.length === 3 && /^[2-9]11$/.test(digits)) return { ok: false, reason: "N11 service codes like 311 or 411 cannot be called: call the service's full 10-digit number instead (a city's 311 line lists one for calls from outside the city)" };
  if (digits.length !== 10) return { ok: false, reason: 'expected a 10-digit US or Canadian phone number, or an international number starting with + and its country code' };
  const area = digits.slice(0, 3);
  const exchange = digits.slice(3, 6);
  if (!/^[2-9]\d\d$/.test(area) || !/^[2-9]\d\d$/.test(exchange)) return { ok: false, reason: 'not a valid North American phone number' };
  if (/^[2-9]11$/.test(area) || (!TOLL_FREE.has(area) && /^[2-9]11$/.test(exchange))) return { ok: false, reason: 'N11 service codes cannot be called' };
  if (PREMIUM.has(area)) return { ok: false, reason: 'premium-rate numbers cannot be called' };
  const e164 = `+1${digits}`;
  if (FOREIGN_NANP.has(area)) return checkAbroad(e164);
  return { ok: true, e164, country: parsePhoneNumberFromString(e164)?.country ?? 'US', home: true };
}

function checkAbroad(plus: string): PhoneCheck {
  const parsed = parsePhoneNumberFromString(plus);
  if (!parsed?.isValid() || !parsed.country) return { ok: false, reason: 'not a valid phone number; write international numbers with their country code, e.g. +31 20 123 4567' };
  const type = parsed.getType();
  if (type === 'SHARED_COST') return { ok: false, reason: SHARED_COST_REFUSAL };
  if (type && UNCALLABLE.has(type)) return { ok: false, reason: 'premium-rate and personal numbers cannot be called' };
  return { ok: true, e164: parsed.number, country: parsed.country, home: false };
}

/**
 * Which of the carrier's prices a number is called at (lib/rates.ts destinationPrice): a landline, a
 * mobile, a freephone number (a UK 0800), a universal access number (a UK 03), or anything else
 * (VoIP, a number that could be either, one of unknown kind).
 */
export function numberKind(e164: string): 'landline' | 'mobile' | 'freephone' | 'uan' | 'other' {
  const type = parsePhoneNumberFromString(e164)?.getType();
  return type === 'FIXED_LINE' ? 'landline' : type === 'MOBILE' ? 'mobile' : type === 'TOLL_FREE' ? 'freephone' : type === 'UAN' ? 'uan' : 'other';
}

/** The digits of a number as someone could read it out: with its country code, and as dialed at home. +442071234567 -> 442071234567, 02071234567 */
export function phoneDigitForms(e164: string): string[] {
  const national = parsePhoneNumberFromString(e164)?.formatNational().replace(/\D/g, '');
  return [...new Set([e164.replace(/\D/g, ''), ...(national ? [national] : [])])];
}

/** The phone numbers written in `text` with their country code ("+1 248 262 5256", "+442071234567"), as E.164. A number without one could be anything: a claim number, a policy, a date. */
export function phonesIn(text: string): string[] {
  return findPhoneNumbersInText(text).map((found) => found.number.number);
}

/** `text` with each phone number written with its country code (as phonesIn finds them) put the way `say` writes it. */
export function replacePhones(text: string, say: (e164: string) => string): string {
  let out = '';
  let at = 0;
  for (const found of findPhoneNumbersInText(text)) {
    out += text.slice(at, found.startsAt) + say(found.number.number);
    at = found.endsAt;
  }
  return out + text.slice(at);
}

/** A number's country calling code: +14155550123 -> "1", +34612345678 -> "34". */
export function callingCode(e164: string): string | undefined {
  return parsePhoneNumberFromString(e164)?.countryCallingCode;
}

/**
 * A number in its country's groups, the way people read one out: as dialed at home to someone in a
 * country with the same calling code (`home`), with its country code to anyone else.
 * +14155550123 -> 415-555-0123; +34612345678 -> 612-34-56-78 at home ("34"), +34 612-34-56-78 elsewhere.
 */
export function groupedPhone(e164: string, home = '1'): string {
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed) return e164;
  const cc = parsed.countryCallingCode;
  const [prefix, rest] = cc === home ? ['', parsed.formatNational()] : [`+${cc} `, parsed.formatInternational().slice(cc.length + 2)];
  return prefix + rest.replace(/[()]/g, '').trim().split(/[\s-]+/).join('-');
}

/** +14155550123 -> (415) 555-0123; +31201234567 -> +31 20 123 4567 */
export function formatPhone(e164: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  if (m) return `(${m[1]}) ${m[2]}-${m[3]}`;
  return parsePhoneNumberFromString(e164)?.formatInternational() ?? e164;
}
