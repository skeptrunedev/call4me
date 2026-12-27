import { LISTED_PRICE_CENTS } from './rates';

/**
 * Where call4me calls (every country the carrier rates, but EMBARGOED) and from which number, and the same in words for
 * tool descriptions and pages, so what agents are told can't fall behind what is allowed.
 */

/**
 * Europe, where any account may call businesses from any of its numbers: from a European number
 * when it holds one, else from its US number. EU and EEA countries, the UK and Switzerland; calls
 * there cost the carrier a few cents a minute at most.
 */
export const EUROPE = new Set([
  'AT', 'BE', 'BG', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GB', 'GR', 'HR', 'HU', 'IE', 'IS', 'IT', 'LI', 'LT', 'LU', 'LV', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
]);

/**
 * The EEA (Europe less the UK and Switzerland). A call into it from an EEA caller ID is charged the
 * carrier's local rate; from anywhere else some carriers add a surcharge: Greek mobiles cost
 * $0.0325/min from an EEA number and $0.4611/min from a US one (lib/rates.ts).
 */
export const EEA = new Set([...EUROPE].filter((c) => c !== 'GB' && c !== 'CH'));

/**
 * Countries whose calls go out from the free US number even when the user has verified a number of
 * their own there (used only when asked for): the countries an account could call from its US
 * number before every country was opened (Dec 27), the UAE and Japan among them, where carriers
 * refuse a local caller ID they didn't issue. Elsewhere outside Europe, a verified own number in
 * the country goes ahead of the US number (services/numbers.ts callerId).
 */
export const FROM_HOME = new Set([...EUROPE, 'AE', 'JP', 'TH', 'BR', 'NP', 'UZ', 'ID', 'AU', 'SG', 'CN']);

/**
 * Countries under a full US embargo, which call4me doesn't call though the carrier would: every
 * other country it rates is open to every account (services/numbers.ts CALLABLE).
 */
export const EMBARGOED: ReadonlySet<string> = new Set(['CU', 'IR', 'KP']);

/**
 * Countries call4me calls but where it never rings a person to join a call: their leg isn't billed
 * on top of the call's own price, which covers one leg. Those whose mobiles are priced above 75c
 * (lib/rates.ts), China first at $0.7225/min to the carrier, outside Europe, where people join from
 * a European number the account holds as before European mobiles had prices of their own.
 */
export const NO_JOINING: ReadonlySet<string> = new Set(Object.entries(LISTED_PRICE_CENTS).filter(([country, p]) => p.mobile > 75 && !EUROPE.has(country)).map(([country]) => country));

/** Calling coverage for descriptions; current prices are returned by the account tools. */
export const CALLING_COVERAGE = "from a number the account holds in the country, else (Europe) a European one, else its US number, and the business then sees a US caller ID";
