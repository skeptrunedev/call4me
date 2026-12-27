/**
 * Which countries the phone carrier rates calls to, and what calls to the countries opened on
 * Dec 27, 2026 cost, from its public price list. Writes src/server/lib/carrier-prices.ts.
 *
 *   npm run destination-prices
 *
 * The price rule is lib/rates.ts's: 1.5x what reaching the country costs us, plus $0.002 Call
 * Control and $0.05 GPT-Live a minute, rounded up to 5c. What it costs us is the country's highest
 * landline or mobile rate that the outbound profile accepts (telnyx.ts MAX_DESTINATION_RATE; the
 * carrier refuses dearer ones) from any caller ID the call may go out from: a US one, or one in the
 * country (the list's 'local' rates, sometimes dearer). So no call there is billed at a loss.
 * Freephone, premium, shared-cost and other special-service rows are left out: lib/phone.ts refuses
 * most of those before dialing. Countries this leaves at or under the standard price get no price.
 * Destinations callable before Dec 27 (home +1 numbers, lib/coverage.ts FROM_HOME, and the ones
 * priced by hand in lib/rates.ts from the carrier's records of real calls) keep their prices, and
 * so do calls from a number in a country whose numbers were sold before then (services/numbers.ts
 * COUNTRIES; services/dialer.ts pricePerMinuteTo): those are priced for a US caller ID only.
 *
 * The list is the one telnyx.com/pricing/elastic-sip shows (telnyx.com/pricing.md); it needs no key.
 */
import { writeFileSync } from 'node:fs';
import { FROM_HOME } from '../src/server/lib/coverage';
import { HOME_COUNTRIES } from '../src/server/lib/phone';
import { COUNTRIES } from '../src/server/services/numbers';
import { MEASURED_PRICE_CENTS } from '../src/server/lib/rates';
import { MAX_DESTINATION_RATE } from '../src/server/lib/telnyx';

const FEED = 'https://api.telnyx.com/v2/pricing/products/elastic-sip-outbound';
const STANDARD_CENTS = 25;
const PER_MINUTE_FEES = 0.002 + 0.05;
const SPECIAL = /special|freephone|toll-free|shared|premium|personal|universal access|satellite|ngn|audiotext|paging|voicemail/i;
/**
 * Places the price list rates under another country's code, because they share its numbering plan:
 * the Caribbean Netherlands and Curaçao (+599, the list's old AN, which the outbound profile
 * refuses: it takes BQ and CW), Saint Barthélemy and Saint Martin (+590), Guernsey, Jersey and the
 * Isle of Man (+44), Åland (+358), Christmas and Cocos Islands (+61), Svalbard (+47), Vatican City
 * (+39) and Western Sahara (+212).
 */
const PRICED_AS: Readonly<Record<string, string>> = { BQ: 'AN', CW: 'AN', BL: 'GP', MF: 'GP', GG: 'GB', JE: 'GB', IM: 'GB', AX: 'FI', CC: 'AU', CX: 'AU', SJ: 'NO', VA: 'IT', EH: 'MA' };
const OUT = new URL('../src/server/lib/carrier-prices.ts', import.meta.url);

type Row = { iso: string; origination_prefixes: string | null; description: string; rate: string };

async function feed(): Promise<{ rows: Row[]; updated: string }> {
  const rows: Row[] = [];
  for (let page = 1; ; page++) {
    const res = await fetch(`${FEED}?page%5Bsize%5D=250&page%5Bnumber%5D=${page}`);
    if (!res.ok) throw new Error(`price list page ${page}: HTTP ${res.status}`);
    const body = (await res.json()) as { data: Row[]; meta: { total_pages: number; updated_at: string } };
    rows.push(...body.data);
    if (page >= body.meta.total_pages) return { rows, updated: body.meta.updated_at };
  }
}

const { rows, updated } = await feed();
type Cost = { rate: number; row: string };
/** Each country's dearest rate the profile accepts, from a US caller ID (`us`) or one there (`local`). */
const highest = (origin: 'us' | 'local') => {
  const costs = new Map<string, Cost>();
  for (const r of rows) {
    // A null origination list is the rate for any caller ID, ours (+1) included. Prefix lists
    // (EEA and UK callers) are rates our numbers there get, priced in lib/rates.ts by hand.
    if (r.origination_prefixes !== (origin === 'us' ? null : 'local') || SPECIAL.test(r.description)) continue;
    const rate = Number(r.rate);
    if (!(rate <= MAX_DESTINATION_RATE)) continue;
    const top = costs.get(r.iso);
    if (!top || rate > top.rate) costs.set(r.iso, { rate, row: r.description });
  }
  for (const [place, listedAs] of Object.entries(PRICED_AS)) {
    const cost = costs.get(listedAs);
    if (cost) costs.set(place, cost);
  }
  costs.delete('AN');
  return costs;
};
const costs = highest('us');
const local = highest('local');
/** What a call to `iso` may cost us: from a number there too, unless those keep their old price. */
const costOf = (iso: string): Cost => {
  const us = costs.get(iso)!;
  const there = iso in COUNTRIES ? undefined : local.get(iso);
  return there && there.rate > us.rate ? { rate: there.rate, row: `${there.row}, from a number there` } : us;
};

const rated = [...costs.keys()].filter((iso) => /^[A-Z]{2}$/.test(iso)).sort();
const priced = rated
  .filter((iso) => !HOME_COUNTRIES.has(iso) && !FROM_HOME.has(iso) && !(iso in MEASURED_PRICE_CENTS))
  .map((iso) => ({ iso, ...costOf(iso), cents: Math.ceil(Math.round((1.5 * costOf(iso).rate + PER_MINUTE_FEES) * 1e4) / 500) * 5 }))
  .filter((p) => p.cents > STANDARD_CENTS);

const wrap = (items: string[], per: number) => {
  const lines: string[] = [];
  for (let i = 0; i < items.length; i += per) lines.push(`  ${items.slice(i, i + per).join(', ')},`);
  return lines.join('\n');
};
writeFileSync(
  OUT,
  `// Generated by scripts/destination-prices.ts from the carrier's price list of ${updated.slice(0, 10)}.
// Refresh it with npm run destination-prices.

/** Countries the carrier rates calls to from a US caller ID, at no more than MAX_DESTINATION_RATE. */
export const CARRIER_RATED: ReadonlySet<string> = new Set([
${wrap(rated.map((iso) => `'${iso}'`), 16)}
]);

/**
 * Cents a minute for calls to the countries opened on Dec 27, 2026 that cost more to reach than
 * the standard price covers (lib/rates.ts).
 */
export const CARRIER_PRICE_CENTS: Readonly<Record<string, number>> = {
${wrap(priced.map((p) => `${p.iso}: ${p.cents}`), 12)}
};
`,
);
console.log(`${rated.length} countries rated, ${priced.length} of those opened Dec 27 priced above ${STANDARD_CENTS}c; list of ${updated}`);
for (const p of priced) console.log(`${p.iso} ${p.cents}c  ($${p.rate}/min: ${p.row})`);
