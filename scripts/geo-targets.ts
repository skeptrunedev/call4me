/**
 * Build the third-party target list from saved geo runs: every page an engine cited or surfaced for
 * our buyer questions, how often, and whether it names call4me (OpenAEO knowledge/playbooks/
 * third-party-lists-and-listicles.md). In Jam's audits, an answer that cited a third-party page
 * naming the brand named the brand in a median 25% of answers; without one, 0.6%. Our own site
 * supplied about 1% of citations, so this list, not more pages on call4.me, is the growth surface.
 *
 *   npm run geo:targets -- [--dir scratch/geo] [--out scratch/geo/third-party-targets.md] [--limit 120]
 *
 * Reads every scratch/geo/*.json run (old and new format), fetches each third-party page once, and
 * sorts by how many answers cited it. Pages we could not read (403, JavaScript-only, timeout) are
 * marked unread and are not counted as missing. Needs no API key. Network only.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { dir: { type: 'string', default: 'scratch/geo' }, out: { type: 'string', default: 'scratch/geo/third-party-targets.md' }, limit: { type: 'string', default: '120' }, concurrency: { type: 'string', default: '8' } } });
const dir = values.dir!;
const limit = Number(values.limit);
const concurrency = Number(values.concurrency);

const config = JSON.parse(readFileSync(new URL('geo-check.json', import.meta.url), 'utf8')) as {
  brand: { pattern: string; host: string };
  competitors: Record<string, string>;
};
const BRAND = new RegExp(config.brand.pattern, 'i');
const competitors = Object.entries(config.competitors).map(([name, pattern]) => ({ name, re: new RegExp(pattern, 'i') }));
const host = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

interface Row { url: string; host: string; cited: number; surfaced: number; runs: Set<string> }
const rows = new Map<string, Row>();
const runs = readdirSync(dir).filter((f) => f.endsWith('.json'));
if (runs.length === 0) throw new Error(`no run .json files in ${dir}`);

for (const file of runs) {
  let body: { answers?: { urls?: string[]; sources?: string[]; domains?: string[] }[] };
  try { body = JSON.parse(readFileSync(`${dir}/${file}`, 'utf8')); } catch { continue; }
  for (const answer of body.answers ?? []) {
    for (const [urls, field] of [[answer.urls ?? [], 'cited'], [answer.sources ?? [], 'surfaced']] as const) {
      for (const raw of urls) {
        const url = raw.split('#')[0];
        if (!url || !/^https?:/.test(url)) continue;
        const h = host(url);
        if (!h || h === config.brand.host || h.endsWith(`.${config.brand.host}`)) continue;
        const row = rows.get(url) ?? { url, host: h, cited: 0, surfaced: 0, runs: new Set<string>() };
        row[field] += 1;
        row.runs.add(file);
        rows.set(url, row);
      }
    }
  }
}
if (rows.size === 0) throw new Error(`no third-party URLs found in ${runs.length} runs`);

/** One fetch per URL, reduced to readable text. A page we cannot read is marked, not called missing. */
async function inspect(row: Row): Promise<{ status: number | string; readable: boolean; brand: boolean; found: string[] }> {
  try {
    const response = await fetch(row.url, {
      redirect: 'follow',
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(20_000),
    });
    const type = response.headers.get('content-type') ?? '';
    if (!response.ok || !/text\/html|text\/plain|application\/xml|text\/markdown/.test(type)) {
      return { status: response.status, readable: false, brand: false, found: [] };
    }
    const html = (await response.text()).slice(0, 2_000_000);
    const text = html
      .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&[a-z]+;|&#\d+;/gi, ' ')
      .replace(/\s+/g, ' ');
    // A page under 200 words of text is JavaScript-rendered or a redirect stub, not judged.
    const readable = text.trim().split(' ').length > 200;
    return { status: response.status, readable, brand: readable && BRAND.test(text), found: readable ? competitors.filter((c) => c.re.test(text)).map((c) => c.name) : [] };
  } catch (error) {
    return { status: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'error', readable: false, brand: false, found: [] };
  }
}

const targets = [...rows.values()].sort((a, b) => b.cited - a.cited || b.surfaced - a.surfaced).slice(0, limit);
const results: { row: Row; check: Awaited<ReturnType<typeof inspect>> }[] = [];
let next = 0;
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (next < targets.length) {
    const row = targets[next++];
    results.push({ row, check: await inspect(row) });
    process.stderr.write(`\r${results.length}/${targets.length} pages`);
  }
}));
process.stderr.write('\n');

const byUrl = results.sort((a, b) => b.row.cited - a.row.cited || b.row.surfaced - a.row.surfaced);
/** A competitor's own site can be corrected but not pitched to an editor; a platform doc can list us. */
const vendorTokens = Object.keys(config.competitors)
  .flatMap((name) => name.toLowerCase().replace(/\(.*?\)/g, '').split(/\s+/))
  .filter((t) => t.length >= 4);
const isVendor = (row: Row) => vendorTokens.some((t) => row.host.includes(t));
/** Support and docs sites of the big platforms: no editor to pitch, but an entry can often be requested. */
const PLATFORM = /^(support|help|help-lb|developers|docs|platform|blog)\.|^(apps|play)\.|^(docs\.fcc\.gov|consumerfinance\.gov)$/;
const isRegistry = (row: Row) => row.host === 'github.com' || row.host === 'en.wikipedia.org' || row.host.endsWith('registry.modelcontextprotocol.io');
const pitch = byUrl.filter((r) => r.check.readable && !r.check.brand && r.row.cited > 0 && !isVendor(r.row) && !PLATFORM.test(r.row.host) && !isRegistry(r.row));
const registry = byUrl.filter((r) => r.check.readable && !r.check.brand && r.row.cited > 0 && isRegistry(r.row));
const vendor = byUrl.filter((r) => r.check.readable && !r.check.brand && r.row.cited > 0 && (isVendor(r.row) || PLATFORM.test(r.row.host)));
const listed = byUrl.filter((r) => r.check.readable && r.check.brand);
const unread = byUrl.filter((r) => !r.check.readable);
const clean = (s: string) => s.replace(/\|/g, '\\|');
const line = ({ row, check }: { row: Row; check: { status: number | string; readable: boolean; brand: boolean; found: string[] } }) =>
  `| ${row.cited} | ${row.surfaced} | ${check.status} | ${check.readable ? (check.brand ? 'listed' : '**missing**') : 'unread'} | ${clean(check.found.join(', ') || '')} | ${clean(row.url)} |`;

const out = [
  '# Third-party pages that feed our answers',
  '',
  `Built ${new Date().toISOString().slice(0, 10)} from ${runs.length} saved runs in \`${dir}\`: ${rows.size} third-party URLs, ${targets.length} fetched.`,
  '`cited` is answers that cited the page; `surfaced` is answers whose search results included it. A page we could not read is not missing.',
  '',
  '## Pitch these: cited, readable, independent, and they do not name call4me',
  '',
  '| cited | surfaced | status | call4me | competitors on the page | url |',
  '| ---: | ---: | ---: | --- | --- | --- |',
  ...(pitch.length ? pitch.map(line) : ['| - | - | - | - | - | none |']),
  '',
  '## Lists and registries: submit, do not pitch',
  '',
  '| cited | surfaced | status | call4me | competitors on the page | url |',
  '| ---: | ---: | ---: | --- | --- | --- |',
  ...(registry.length ? registry.map(line) : ['| - | - | - | - | - | none |']),
  '',
  '## Competitor and platform pages (fix or get listed, no editor to pitch)',
  '',
  '| cited | surfaced | status | call4me | competitors on the page | url |',
  '| ---: | ---: | ---: | --- | --- | --- |',
  ...(vendor.length ? vendor.map(line) : ['| - | - | - | - | - | none |']),
  '',
  '## Already listed (ask for a better position or a fuller entry)',
  '',
  '| cited | surfaced | status | call4me | competitors on the page | url |',
  '| ---: | ---: | ---: | --- | --- | --- |',
  ...(listed.length ? listed.map(line) : ['| - | - | - | - | - | none |']),
  '',
  '## Unread (check these by hand before calling them missing)',
  '',
  '| cited | surfaced | status | call4me | competitors on the page | url |',
  '| ---: | ---: | ---: | --- | --- | --- |',
  ...(unread.length ? unread.map(line) : ['| - | - | - | - | - | none |']),
  '',
  '## How to use it',
  '',
  '1. Start with the top of the pitch list: those are the pages engines already read when answering.',
  '2. Most cited third-party pages in this category are other products, not roundups, so the usual ask is "name us where you compare who makes the call", not "add us to your list". The lines, registries and platform pages are the exceptions: there the ask is a listing.',
  '3. One email to the author or editor, a ready-to-paste entry (what we do, who it is for, one sourced number such as the per-minute price), one line on why the list is incomplete without us, two follow-ups a week apart.',
  '4. Never ask them to remove a competitor. Ask for the correction with a source when a page states something false about us.',
  '5. Re-run `npm run geo:targets` after each geo run; new roundups appear constantly.',
  '',
].join('\n');
writeFileSync(values.out!, out);
console.log(`Wrote ${values.out}`);
console.log(`pitch ${pitch.length}, registry ${registry.length}, listed ${listed.length}, vendor ${vendor.length}, unread ${unread.length}`);
for (const r of pitch.slice(0, 12)) console.log(`  ${r.row.cited} cited  ${r.row.url}`);
