import { CARRIER_PRICES, OUT_OF_REACH, type Deck } from './carrier-prices';
import { getCountryCallingCode, type CountryCode } from 'libphonenumber-js/max';
import { numberKind } from './phone';

/**
 * Per-minute prices for destinations the carrier charges far more to reach than the standard
 * rate (PRICE_PER_MINUTE_CENTS), from a US caller ID, set by hand from the carrier's records of real
 * calls before its price list could be read (Dec 27, 2026). Each is about 1.5x our cost to reach a
 * mobile there plus $0.002 Call Control and $0.05 GPT-Live a minute. GR's: a Greek mobile cost
 * $0.4611/min from a US number (2026-11-03). CN's: $0.7225/min from a US number, billed by the whole
 * minute, to landlines and mobiles alike (calls to Shenzhen, China Telecom and China Unicom on
 * 2026-12-22). They stay a floor under the carrier's prices from a US caller ID below.
 */
export const MEASURED_PRICE_CENTS: Readonly<Record<string, number>> = { AE: 40, JP: 40, PH: 40, PA: 50, GH: 60, BO: 60, UA: 65, GR: 75, UZ: 40, CN: 115 };

/**
 * A destination's prices from a US caller ID (the free number) by kind of number called: the
 * carrier's plain deck, never under the price measured above. Null where both are the standard one.
 */
function fromUs(country: string): Omit<Deck, 'from'> | null {
  const plain = CARRIER_PRICES[country]?.find((d) => d.from === null);
  const floor = MEASURED_PRICE_CENTS[country] ?? 0;
  if (!plain && !floor) return null;
  const at = (kind: keyof Omit<Deck, 'from'>) => Math.max(plain?.[kind] ?? 0, floor);
  return { landline: at('landline'), mobile: at('mobile'), freephone: at('freephone'), uan: at('uan'), other: at('other') };
}

const PRICED = [...new Set([...Object.keys(CARRIER_PRICES), ...Object.keys(MEASURED_PRICE_CENTS)])].flatMap((c) => {
  const p = fromUs(c);
  return p ? [[c, p] as const] : [];
});

/**
 * Each destination's highest price per minute from a US caller ID, where it's above the standard
 * one: the most a call there can cost, to a VoIP, freephone or other non-geographic number.
 */
export const DESTINATION_PRICE_CENTS: Readonly<Record<string, number>> = Object.fromEntries(PRICED.map(([c, p]) => [c, p.other]));

/** The standard price a minute (PRICE_PER_MINUTE_CENTS), which scripts/destination-prices.ts never prices under. */
const STANDARD_CENTS = 25;

/**
 * Each destination's prices from a US caller ID to a landline and to a mobile, where a mobile's is
 * above the standard price: what pages and tools list as a country's prices.
 */
export const LISTED_PRICE_CENTS: Readonly<Record<string, { landline: number; mobile: number }>> = Object.fromEntries(
  PRICED.filter(([, p]) => p.mobile > STANDARD_CENTS).map(([c, p]) => [c, { landline: p.landline, mobile: p.mobile }]),
);

type Kind = keyof Omit<Deck, 'from'>;

/**
 * What a call to `country` costs a minute from a caller ID whose digits begin `from.digits`, or null
 * for the standard price: by the deck the carrier rates that caller ID with (lib/carrier-prices.ts:
 * one in the country called, a calling code it lists, else its plain rates) and the kind of number
 * called.
 */
function deckPrice(country: string, kind: Kind, from: { digits: string; country: string } | null): number | null {
  const decks = CARRIER_PRICES[country] ?? [];
  const listed = (d: Deck) => (Array.isArray(d.from) ? Math.max(0, ...d.from.filter((p) => from?.digits.startsWith(p)).map((p) => p.length)) : 0);
  // The carrier's deck for this caller ID: its own country's, else the longest calling code listed,
  // else the plain one. Both, where one in the country called is also listed, at the dearer.
  const own = from?.country === country ? decks.filter((d) => d.from === 'local') : [];
  const best = Math.max(0, ...decks.map(listed));
  const matched = [...own, ...(best ? decks.filter((d) => listed(d) === best) : [])];
  if (!matched.length) return fromUs(country)?.[kind] ?? null;
  return Math.max(...matched.map((d) => d[kind]));
}

/**
 * What a call to `to` costs a minute from caller ID `from` (null: the free US number), or null for
 * the standard price, by the kind of number called (lib/phone.ts numberKind). A Belgian landline is
 * the standard price from the free US number and a Belgian mobile $1.00/min, and both are the
 * standard price from a Dutch number. A UK 0800 or 03 number is the standard price from a US or UK
 * caller ID, though a UK VoIP number is not.
 */
export function destinationPrice(to: { e164: string; country: string }, from: { e164: string; country: string } | null): number | null {
  return deckPrice(to.country, numberKind(to.e164), from && { digits: from.e164.replace(/\D/g, ''), country: from.country });
}

/**
 * The kind of number `to` is when the carrier connects no call to that kind in its country from any
 * caller ID (lib/carrier-prices.ts OUT_OF_REACH), else null: a Samoan mobile is 'mobile'.
 */
export function outOfReach(to: { e164: string; country: string }): 'landline' | 'mobile' | null {
  const kind = numberKind(to.e164);
  return (kind === 'landline' || kind === 'mobile') && OUT_OF_REACH[to.country]?.includes(kind) ? kind : null;
}

/** Whether call4me calls only `country`'s landlines: its mobiles are out of reach. */
export const landlinesOnly = (country: string) => OUT_OF_REACH[country]?.includes('mobile') ?? false;

/**
 * What calls to `country`'s landlines and mobiles cost a minute from a number the account holds
 * there, or null where both are the standard price. It goes by the country's calling code, so a
 * number whose longer prefix the carrier rates otherwise may cost more or less.
 */
export function heldPrices(country: string): { landline: number; mobile: number } | null {
  const from = { digits: getCountryCallingCode(country as CountryCode), country };
  const landline = deckPrice(country, 'landline', from) ?? STANDARD_CENTS;
  const mobile = deckPrice(country, 'mobile', from) ?? STANDARD_CENTS;
  return mobile > STANDARD_CENTS || landline > STANDARD_CENTS ? { landline, mobile } : null;
}

/** Zero data retention (services/zdr.ts) costs this many times a call's price per minute. */
export const ZDR_PRICE_MULTIPLIER = 1.5;

/** A call's per-minute price with zero data retention on or off, rounded up to the cent. */
export const zdrPrice = (cents: number, zdr: boolean | number) => (zdr ? Math.ceil(cents * ZDR_PRICE_MULTIPLIER) : cents);
