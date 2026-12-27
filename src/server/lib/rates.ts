import { CARRIER_PRICE_CENTS } from './carrier-prices';

/**
 * Per-minute prices for destinations the carrier charges far more to reach than the standard
 * rate (PRICE_PER_MINUTE_CENTS). A call there is held and billed at this price instead.
 * Each is about 1.5x our cost to reach a mobile there: the carrier's outbound rate
 * (telnyx.com/pricing/elastic-sip/<cc>, checked 2026-10-01: AE 0.22, PH 0.192, PA 0.295,
 * GH 0.335, BO 0.357, UA 0.393, JP 0.207 $/min) plus $0.002 Call Control and $0.05 GPT-Live.
 */
// TH needs no price of its own: $0.084/min to fixed and mobile lines (checked 2026-11-03), inside the
// standard rate. GR's published rate ($0.0325/min to mobiles) is for calls from a European caller ID;
// from a US one a Greek mobile costs $0.4611/min (the carrier's record of a call on 2026-11-03).
// BR needs no price of its own either: a mobile there costs $0.0201/min from a US number (the
// carrier's record of a call on 2026-11-06), inside the standard rate.
// NP has no published rate: until a call's record shows it, the standard price stands and
// MAX_DESTINATION_RATE caps it.
// UZ is published at $0.12/min to fixed lines and $0.136 to mobiles (checked 2026-11-07), maybe more
// from a US caller ID: priced at the 40c tier until a call's record shows the rate.
// ID is published at $0.0688/min to fixed lines and $0.0888 to mobiles (checked 2026-11-10): the
// standard price covers it.
// AU is published at $0.0119/min to fixed lines and $0.03 to mobiles (checked 2026-11-22), and a
// call to a Sydney landline from a US caller ID was billed $0.0152/min: the standard price covers it.
// SG has no published rate any more (the carrier's country pages now show only US rates); others put
// Telnyx at $0.013/min there and Twilio at SGD 0.0538 (about $0.04) to mobiles (checked 2026-12-08): the
// standard price covers it until a call's record shows the rate, and MAX_DESTINATION_RATE caps it.
// CN costs $0.7225/min from a US number, billed by the whole minute, to landlines and mobiles alike
// (the carrier's records of calls to Shenzhen, China Telecom and China Unicom on 2026-12-22).
export const MEASURED_PRICE_CENTS: Readonly<Record<string, number>> = { AE: 40, JP: 40, PH: 40, PA: 50, GH: 60, BO: 60, UA: 65, GR: 75, UZ: 40, CN: 115 };

/**
 * Every destination's own price: the ones above, and those of the countries opened on Dec 27, 2026
 * (every country the carrier connects, lib/coverage.ts), priced by the same rule from the
 * carrier's price list (scripts/destination-prices.ts).
 */
export const DESTINATION_PRICE_CENTS: Readonly<Record<string, number>> = { ...CARRIER_PRICE_CENTS, ...MEASURED_PRICE_CENTS };

/** Zero data retention (services/zdr.ts) costs this many times a call's price per minute. */
export const ZDR_PRICE_MULTIPLIER = 1.5;

/** A call's per-minute price with zero data retention on or off, rounded up to the cent. */
export const zdrPrice = (cents: number, zdr: boolean | number) => (zdr ? Math.ceil(cents * ZDR_PRICE_MULTIPLIER) : cents);
