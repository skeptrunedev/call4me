/**
 * What calls to each country cost, from the phone carrier's public price list. Writes
 * src/server/lib/carrier-prices.ts.
 *
 *   npm run destination-prices
 *
 * The carrier rates a call by the number called and the caller ID it goes out from: a US caller ID
 * gets the list's plain rates, and some caller IDs get their own ('local' ones from the country
 * called, EEA ones calling the EEA, and other prefix lists). Each of those groups is a deck here.
 * Its price is lib/rates.ts's rule: 1.5x the dearest rate in the deck that the outbound profile
 * accepts (telnyx.ts MAX_DESTINATION_RATE; the carrier refuses dearer ones), plus $0.002 Call
 * Control and $0.05 GPT-Live a minute, rounded up to 5c, never under the standard price. It is
 * worked out for each kind of number lib/phone.ts numberKind tells apart: landlines (the deck's rows
 * that name no mobile, roaming or VoIP network), mobiles (those and the mobile and roaming rows,
 * since a mobile prefix no row names is billed at the country's plain rate), freephone numbers and
 * universal access numbers (the UK's 03, the list's 'Wide'; each from the landline rows and its own,
 * or as any other number where the list has none of its own) and any other number (every row: VoIP,
 * special-service and other non-geographic ones too). A Belgian landline costs us $0.08/min at most
 * and a Belgian mobile up to $0.62, a UK mobile $0.23 where a UK VoIP number costs $0.49, and a UK
 * 0800 number $0.007. So no call is billed at a loss, and landlines and freephone numbers aren't
 * billed as mobiles or VoIP. A deck missing rows of a kind takes those from the plain rates.
 * Premium, shared-cost, personal, paging and voicemail rows are left out, and so are the UK's NGCS
 * service charges (084, 087 and 09 numbers, premium rate to lib/phone.ts): lib/phone.ts refuses
 * those numbers before dialing. Until Dec 30, 2026 the NGCS rows set every UK number that is neither
 * a landline nor a mobile at up to $1.50/min, 0800 numbers among them. The US and Canada stay at
 * the standard price, which covers them.
 * Embargoed countries (lib/coverage.ts EMBARGOED) are left out: call4me never calls them, so they
 * have no price to list. Landlines or mobiles the list rates only above the cap can't be called from
 * any caller ID, so they are written out as OUT_OF_REACH rather than priced as their country's
 * other numbers: Samoan mobiles once showed as $1.30/min while the carrier refused every call to them.
 *
 * The list is the one telnyx.com/pricing/elastic-sip shows (telnyx.com/pricing.md); it needs no key.
 */
import { writeFileSync } from 'node:fs';
import { EMBARGOED } from '../src/server/lib/coverage';
import { MAX_DESTINATION_RATE } from '../src/server/lib/telnyx';

const FEED = 'https://api.telnyx.com/v2/pricing/products/elastic-sip-outbound';
const STANDARD_CENTS = 25;
const PER_MINUTE_FEES = 0.002 + 0.05;
/** Rows for numbers lib/phone.ts never dials. */
const REFUSED = /premium|shared|personal|paging|voicemail|ngcs/i;
const MOBILE = /mobile|roaming/i;
/** Rows for numbers neither a landline nor a mobile, billed only as numberKind's 'other'. */
const OTHER = /nomadic|voip|special|freephone|toll-free|universal access|\bwide\b|satellite|ngn|short code|non geographic|audiotext/i;
/** Rows for freephone numbers (numberKind 'freephone'), and for universal access ones ('uan'). */
const FREEPHONE = /freephone|toll-free/i;
const UAN = /universal access|\bwide\b/i;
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
const cents = (rate: number) => Math.max(STANDARD_CENTS, Math.ceil(Math.round((1.5 * rate + PER_MINUTE_FEES) * 1e4) / 500) * 5);
const top = (rates: number[]) => (rates.length ? Math.max(...rates) : null);

type Kind = 'landline' | 'mobile' | 'other';
/** The kind of number a row rates, as lib/phone.ts numberKind tells them apart. */
const kindOf = (r: Row): Kind => (OTHER.test(r.description) ? 'other' : MOBILE.test(r.description) ? 'mobile' : 'landline');

/** Each country's rows the profile accepts, by deck: '' for the plain rates, 'local', or a prefix list. */
const decks = new Map<string, Map<string, Row[]>>();
/** The kinds of number each country's plain rates list, at any rate. */
const listed = new Map<string, Set<Kind>>();
for (const r of rows) {
  if (REFUSED.test(r.description) || EMBARGOED.has(r.iso)) continue;
  const from = r.origination_prefixes === null ? '' : r.origination_prefixes === 'local' ? 'local' : r.origination_prefixes.split(',').map((p) => p.trim()).filter(Boolean).sort().join(',');
  if (from === '') listed.set(r.iso, (listed.get(r.iso) ?? new Set<Kind>()).add(kindOf(r)));
  if (!(Number(r.rate) <= MAX_DESTINATION_RATE)) continue;
  const country = decks.get(r.iso) ?? new Map<string, Row[]>();
  country.set(from, [...(country.get(from) ?? []), r]);
  decks.set(r.iso, country);
}
for (const [place, listedAs] of Object.entries(PRICED_AS)) {
  if (decks.has(listedAs)) decks.set(place, decks.get(listedAs)!);
  if (listed.has(listedAs)) listed.set(place, listed.get(listedAs)!);
}
decks.delete('AN');

type Deck = { from: string; landline: number; mobile: number; freephone: number; uan: number; other: number; why: string };
const priced = new Map<string, Deck[]>();
for (const [iso, byFrom] of decks) {
  if (!/^[A-Z]{2}$/.test(iso) || iso === 'US' || iso === 'CA') continue;
  const plain = byFrom.get('') ?? [];
  const fixed = (r: Row) => !OTHER.test(r.description) && !MOBILE.test(r.description);
  const mobileRow = (r: Row) => !OTHER.test(r.description) && MOBILE.test(r.description);
  const named = (kind: RegExp) => (r: Row) => kind.test(r.description);
  // A deck's top rate of one kind, else the plain deck's (a caller ID the carrier lists no such rows
  // for pays those), else null.
  const of = (rs: Row[], kind: (r: Row) => boolean) => top(rs.filter(kind).map((r) => Number(r.rate))) ?? top(plain.filter(kind).map((r) => Number(r.rate)));
  const list: Deck[] = [];
  for (const [from, rs] of byFrom) {
    const landline = of(rs, fixed) ?? 0;
    const mobile = Math.max(landline, of(rs, mobileRow) ?? 0);
    const other = Math.max(mobile, of(rs, named(OTHER)) ?? 0);
    // Freephone (or universal access) numbers at their own rows, never under a landline; where the
    // list has none, the carrier may bill them as any other number.
    const own = (kind: RegExp) => {
      const rate = of(rs, named(kind));
      return rate === null ? other : Math.max(landline, rate);
    };
    const dearest = rs.reduce((a, b) => (Number(b.rate) > Number(a.rate) ? b : a));
    list.push({ from, landline: cents(landline), mobile: cents(mobile), freephone: cents(own(FREEPHONE)), uan: cents(own(UAN)), other: cents(other), why: `$${dearest.rate}/min: ${dearest.description}` });
  }
  const standard = { landline: STANDARD_CENTS, mobile: STANDARD_CENTS, freephone: STANDARD_CENTS, uan: STANDARD_CENTS, other: STANDARD_CENTS };
  const base = list.find((d) => d.from === '') ?? { from: '', ...standard, why: 'no plain rates' };
  // Only what differs from the standard price: the plain deck when it does, and any other deck
  // priced unlike it (a caller ID that the carrier charges less, or more).
  const same = (a: Deck, b: Deck) => a.landline === b.landline && a.mobile === b.mobile && a.freephone === b.freephone && a.uan === b.uan && a.other === b.other;
  const kept = list.filter((d) => (d.from === '' ? d.other > STANDARD_CENTS : !same(d, base)));
  if (kept.length) priced.set(iso, kept.sort((a, b) => (a.from === '' ? -1 : b.from === '' ? 1 : a.from.localeCompare(b.from))));
}

const rated = [...decks.keys()].filter((iso) => /^[A-Z]{2}$/.test(iso) && decks.get(iso)!.has('')).sort();
/**
 * A rated country's landlines or mobiles that no caller ID reaches: its plain rates list them, and
 * no deck of it has one under the cap (a caller ID without rows of that kind pays the plain ones).
 */
const outOfReach = rated.flatMap((iso) => {
  const reached = new Set([...decks.get(iso)!.values()].flat().map(kindOf));
  const kinds = (['landline', 'mobile'] as const).filter((k) => listed.get(iso)?.has(k) && !reached.has(k));
  return kinds.length ? [[iso, kinds] as const] : [];
});
const lists = [...new Set([...priced.values()].flat().map((d) => d.from).filter((f) => f && f !== 'local'))].sort();
const listName = (from: string) => (from === '' ? 'null' : from === 'local' ? "'local'" : `L${lists.indexOf(from)}`);
const wrap = (items: string[], per: number, indent = '  ') => {
  const lines: string[] = [];
  for (let i = 0; i < items.length; i += per) lines.push(`${indent}${items.slice(i, i + per).join(', ')},`);
  return lines.join('\n');
};
writeFileSync(
  OUT,
  `// Generated by scripts/destination-prices.ts from the carrier's price list of ${updated.slice(0, 10)}.
// Refresh it with npm run destination-prices.

/**
 * Countries the carrier rates calls to from a US caller ID, at no more than MAX_DESTINATION_RATE,
 * but the embargoed (lib/coverage.ts EMBARGOED), which call4me never calls.
 */
export const CARRIER_RATED: ReadonlySet<string> = new Set([
${wrap(rated.map((iso) => `'${iso}'`), 16)}
]);

/**
 * Landlines or mobiles the carrier connects no call to from any caller ID, by country: it rates
 * them only above MAX_DESTINATION_RATE, which the outbound profile refuses (D24). Calls to them are
 * turned away before dialing (lib/rates.ts outOfReach).
 */
export const OUT_OF_REACH: Readonly<Record<string, readonly ('landline' | 'mobile')[]>> = {
${outOfReach.map(([iso, kinds]) => `  ${iso}: [${kinds.map((k) => `'${k}'`).join(', ')}],`).join('\n')}
};

/**
 * Cents a minute for a call from a caller ID in \`from\`: null for any caller ID the carrier has no
 * deck of its own for (a US one among them), 'local' for one in the country called, else the
 * calling codes of the caller IDs the carrier rates that way. One price per kind of number called
 * (lib/phone.ts numberKind): a landline, a mobile, a freephone number, a universal access number,
 * or any other.
 */
export type Deck = { from: null | 'local' | readonly string[]; landline: number; mobile: number; freephone: number; uan: number; other: number };

${lists.map((l, i) => `const L${i} = [${l.split(',').map((p) => `'${p}'`).join(', ')}];`).join('\n')}

/**
 * Every destination whose price isn't the standard one for some caller ID: its plain deck first,
 * when that one isn't the standard price, then the decks priced unlike it.
 */
export const CARRIER_PRICES: Readonly<Record<string, readonly Deck[]>> = {
${[...priced].map(([iso, ds]) => `  ${iso}: [${ds.map((d) => `{ from: ${listName(d.from)}, landline: ${d.landline}, mobile: ${d.mobile}, freephone: ${d.freephone}, uan: ${d.uan}, other: ${d.other} }`).join(', ')}],`).join('\n')}
};
`,
);
console.log(`${rated.length} countries rated, ${priced.size} with a price of their own; list of ${updated}`);
for (const [iso, kinds] of outOfReach) console.log(`${iso} out of reach: ${kinds.join(', ')}`);
for (const [iso, ds] of priced) for (const d of ds) console.log(`${iso} ${d.from === '' ? 'us' : d.from === 'local' ? 'local' : `list ${listName(d.from)}`} landline ${d.landline}c mobile ${d.mobile}c freephone ${d.freephone}c uan ${d.uan}c other ${d.other}c  (${d.why})`);
