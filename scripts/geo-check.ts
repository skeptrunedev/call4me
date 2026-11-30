/**
 * Ask an engine's web-search answers the questions people ask before they find us, then score the
 * run the way an AEO audit does (OpenAEO method, knowledge/playbooks in wespreadjam/openaeo):
 * mention, citation, the order our name comes in against tracked competitors, share of voice, and
 * the pages we were read from without being named.
 *
 * Prompts, cohorts, competitor patterns and the name-collision guard live in scripts/geo-check.json.
 * The AEO cohort is the score. Branded prompts are diagnostics for what an engine says about us and
 * are never scored. Local prompts are content-marketing checks and are reported apart so they can't
 * inflate the AEO number. Answers vary run to run, so every prompt asks `samples` times and the
 * report gives rates, not a single yes or no.
 *
 *   npm run geo:check -- [--runs N] [--model gpt-5.5] [--only text] [--cohort aeo] [--out file.json]
 *   npm run geo:check -- --pack        # write the paste pack for the engines we can't call
 *
 * Needs OPENAI_API_KEY (falls back to .dev.vars). Writes every answer to scratch/geo/<time>.json
 * (gitignored) so a rerun can be compared, with a fingerprint of the prompt set: a rerun only
 * compares if that fingerprint is unchanged.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadEnvFile } from 'node:process';
import { parseArgs } from 'node:util';

interface Prompt { id: string; cohort: string; type: string; words: string; samples: number; text: string }
interface Config {
  brand: { name: string; pattern: string; host: string };
  notConfusedWith: Record<string, string>;
  competitors: Record<string, string>;
  prompts: Prompt[];
}

const { values } = parseArgs({
  options: {
    runs: { type: 'string' },
    model: { type: 'string', default: 'gpt-5.5' },
    out: { type: 'string' },
    only: { type: 'string' },
    cohort: { type: 'string' },
    pack: { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '8' },
  },
});

const config = JSON.parse(readFileSync(new URL('geo-check.json', import.meta.url), 'utf8')) as Config;
const ids = new Set<string>();
for (const p of config.prompts) {
  if (ids.has(p.id)) throw new Error(`duplicate prompt id ${p.id}`);
  ids.add(p.id);
}
const BRAND_LABEL = config.brand.name;
const BRAND = new RegExp(config.brand.pattern, 'i');
const CONFUSED = Object.entries(config.notConfusedWith).map(([name, pattern]) => ({ name, re: new RegExp(pattern, 'i') }));
const competitors = Object.entries(config.competitors).map(([name, pattern]) => ({ name, re: new RegExp(pattern, 'i') }));
/** The prompt set fingerprint. A rerun only compares with an earlier run that has the same value. */
const fingerprint = createHash('sha256').update(config.prompts.map((p) => `${p.id}\t${p.text}`).join('\n')).digest('hex').slice(0, 16);

const cohortNames = [...new Set(config.prompts.map((p) => p.cohort))];
let selected = config.prompts;
if (values.cohort) {
  const wanted = values.cohort.split(',').map((c) => c.trim());
  const unknown = wanted.filter((c) => !cohortNames.includes(c));
  if (unknown.length) throw new Error(`unknown cohort ${unknown.join(', ')} (have ${cohortNames.join(', ')})`);
  selected = selected.filter((p) => wanted.includes(p.cohort));
}
if (values.only) selected = selected.filter((p) => p.text.includes(values.only!));
if (selected.length === 0) throw new Error('no prompt matched');
const runsOverride = values.runs ? Number(values.runs) : undefined;
if (runsOverride !== undefined && (!Number.isInteger(runsOverride) || runsOverride < 1)) throw new Error('--runs must be a positive integer');

/** Every prompt ready to paste into an engine we can't call, split by cohort. */
if (values.pack) {
  const lines = [
    '# call4me AEO paste pack',
    '',
    `Prompt set ${fingerprint}. ${new Date().toISOString().slice(0, 10)}.`,
    '',
    'For each prompt, open the consumer app or site (not the API), start a temporary/incognito chat',
    'so your history and memory cannot change the answer, paste the prompt, and save the answer with',
    "the app's copy button (it keeps the links) to `scratch/geo/paste/<engine>/<id>-<n>.md`. Ask each",
    'prompt `samples` times in a fresh chat and keep the sample number in the file name.',
    '',
    'Engines: ChatGPT, Claude, Gemini, Perplexity, Google AI Mode, Copilot. Do the `branded`',
    'cohort in a separate pass: it is the accuracy check, not the score.',
    '',
  ];
  for (const cohort of cohortNames) {
    const rows = selected.filter((p) => p.cohort === cohort);
    if (rows.length === 0) continue;
    lines.push(`## ${cohort}`, '');
    for (const p of rows) lines.push(`${p.id} (${p.type}, ${p.words}, x${runsOverride ?? p.samples})`, '```text', p.text, '```', '');
  }
  const out = values.out ?? new URL('../scratch/geo/paste-pack.md', import.meta.url).pathname;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${lines.join('\n')}\n`);
  console.log(`Wrote ${out} (prompt set ${fingerprint})`);
  process.exit(0);
}

if (!process.env.OPENAI_API_KEY && existsSync('.dev.vars')) loadEnvFile('.dev.vars');
if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not set');
const CONCURRENCY = Number(values.concurrency);
if (!Number.isInteger(CONCURRENCY) || CONCURRENCY < 1) throw new Error('--concurrency must be a positive integer');

interface Named { name: string; offset: number }
interface Answer {
  id: string; prompt: string; cohort: string; type: string; words: string; run: number;
  text: string; urls: string[]; domains: string[];
  mentioned: boolean; brandOffset: number | null; order: number | null; brandSentence: string | null;
  cited: boolean; retrieved: boolean; ourUrls: string[];
  competitors: Named[]; competitorsFirst: string[]; nobodyNamed: boolean;
  queries: string[]; sources: string[]; error?: string;
}

const host = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };
// The tool tags every link with utm_source=openai; drop it so URLs compare across runs.
const clean = (url: string) => url.replace(/[?&]utm_source=openai$/, '').replace(/\?utm_source=openai&/, '?').replace(/\?utm_source=openai$/, '');

/** Sentence spans, so a mention can be judged and shown in the sentence it sits in. */
function sentences(text: string): { start: number; text: string }[] {
  const spans: { start: number; text: string }[] = [];
  let start = 0;
  const re = /(?<=[.!?])\s+|\n+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    spans.push({ start, text: text.slice(start, match.index) });
    start = match.index + match[0].length;
  }
  spans.push({ start, text: text.slice(start) });
  return spans;
}

/** The first offset where the brand is named, skipping sentences that are really another company. */
function findBrand(text: string): { offset: number; sentence: string } | null {
  for (const span of sentences(text)) {
    const hit = BRAND.exec(span.text);
    if (!hit) continue;
    const confused = CONFUSED.find((c) => c.re.test(span.text));
    if (confused) continue;
    return { offset: span.start + hit.index, sentence: span.text.trim().slice(0, 300) };
  }
  return null;
}

async function ask(prompt: Prompt, run: number): Promise<Answer> {
  const blank: Answer = {
    id: prompt.id, prompt: prompt.text, cohort: prompt.cohort, type: prompt.type, words: prompt.words, run,
    text: '', urls: [], domains: [], mentioned: false, brandOffset: null, order: null, brandSentence: null,
    cited: false, retrieved: false, ourUrls: [], competitors: [], competitorsFirst: [], nobodyNamed: true,
    queries: [], sources: [],
  };
  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: values.model, tools: [{ type: 'web_search' }], include: ['web_search_call.action.sources'], input: prompt.text, store: false }),
      signal: AbortSignal.timeout(300_000),
    });
    if (!response.ok) return { ...blank, error: `OpenAI ${response.status}: ${(await response.text()).slice(0, 200)}` };
    const body = await response.json() as { output?: { type: string; action?: { query?: string; queries?: string[]; sources?: { url?: string }[] }; content?: { text?: string; annotations?: { url?: string }[] }[] }[] };
    const parts = (body.output ?? []).filter((o) => o.type === 'message').flatMap((o) => o.content ?? []);
    const text = parts.map((c) => c.text ?? '').join('');
    const urls = [...new Set(parts.flatMap((c) => c.annotations ?? []).flatMap((a) => (a.url ? [clean(a.url)] : [])))];
    const domains = [...new Set(urls.map(host))];
    const searches = (body.output ?? []).filter((o) => o.type === 'web_search_call').map((o) => o.action ?? {});
    const queries = [...new Set(searches.flatMap((a) => a.queries ?? (a.query ? [a.query] : [])))];
    const sources = [...new Set(searches.flatMap((a) => a.sources ?? []).flatMap((s) => (s.url ? [clean(s.url)] : [])))];
    const brand = findBrand(text);
    const named = competitors
      .map((c) => { const hit = c.re.exec(text); return hit ? { name: c.name, offset: hit.index } : null; })
      .filter((n): n is Named => n !== null)
      .sort((a, b) => a.offset - b.offset);
    // Where our name comes in against the tracked competitors, 1 being first.
    const order = brand === null ? null : 1 + named.filter((n) => n.offset < brand.offset).length;
    const ourUrls = sources.filter((u) => host(u) === config.brand.host);
    return {
      ...blank, text, urls, domains,
      mentioned: brand !== null, brandOffset: brand?.offset ?? null, order, brandSentence: brand?.sentence ?? null,
      cited: domains.includes(config.brand.host), retrieved: ourUrls.length > 0, ourUrls,
      competitors: named, competitorsFirst: named.map((n) => n.name),
      nobodyNamed: brand === null && named.length === 0,
      queries, sources,
    };
  } catch (error) {
    return { ...blank, error: error instanceof Error ? error.message : String(error) };
  }
}

const jobs = selected.flatMap((prompt) => Array.from({ length: runsOverride ?? prompt.samples }, (_, run) => () => ask(prompt, run + 1)));
const answers: Answer[] = [];
let next = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < jobs.length) {
    const answer = await jobs[next++]();
    answers.push(answer);
    process.stderr.write(`\r${answers.length}/${jobs.length} answers`);
  }
}));
process.stderr.write('\n');

const ok = answers.filter((a) => !a.error);
const pct = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : 'n/a');
const tally = (names: string[]) => [...names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);

const summary = (mine: Answer[]) => {
  const named = mine.filter((a) => a.mentioned);
  const competitorNames = mine.flatMap((a) => a.competitorsFirst);
  const total = named.length + competitorNames.length;
  return {
    answers: mine.length,
    mentioned: named.length,
    cited: mine.filter((a) => a.cited).length,
    retrieved: mine.filter((a) => a.retrieved).length,
    retrievedNotNamed: mine.filter((a) => a.retrieved && !a.mentioned).length,
    firstNamed: mine.filter((a) => a.order === 1).length,
    meanOrder: named.length ? Math.round((10 * named.reduce((s, a) => s + (a.order ?? 0), 0)) / named.length) / 10 : null,
    nobodyNamed: mine.filter((a) => a.nobodyNamed).length,
    shareOfVoice: total ? Math.round((1000 * named.length) / total) / 10 : null,
  };
};

const cohorts = cohortNames.filter((c) => selected.some((p) => p.cohort === c));
console.log(`${values.model}, prompt set ${fingerprint}, ${selected.length} prompts: ${ok.length} answers, ${answers.length - ok.length} failed\n`);
console.log('cohort    answers  mentioned  cited  in-results  results-not-named  first-named  avg-order  nobody-named  share-of-voice');
for (const cohort of cohorts) {
  const s = summary(ok.filter((a) => a.cohort === cohort));
  console.log(`${cohort.padEnd(9)} ${String(s.answers).padStart(7)}  ${`${s.mentioned} (${pct(s.mentioned, s.answers)})`.padStart(11)}  ${String(s.cited).padStart(5)}  ${String(s.retrieved).padStart(9)}  ${String(s.retrievedNotNamed).padStart(11)}  ${String(s.firstNamed).padStart(11)}  ${String(s.meanOrder ?? '-').padStart(9)}  ${String(s.nobodyNamed).padStart(12)}  ${String(s.shareOfVoice ?? '-').padStart(14)}`);
}
console.log('\nid    m/n  order  cited  retrieved  prompt');
for (const prompt of selected) {
  const mine = ok.filter((a) => a.id === prompt.id);
  if (mine.length === 0) continue;
  const orders = mine.filter((a) => a.order !== null).map((a) => a.order);
  console.log(`${prompt.id.padEnd(5)} ${`${mine.filter((a) => a.mentioned).length}/${mine.length}`.padEnd(4)} ${(orders.length ? (orders.reduce((s, n) => s + n!, 0) / orders.length).toFixed(1) : '-').padEnd(6)} ${String(mine.filter((a) => a.cited).length).padEnd(6)} ${String(mine.filter((a) => a.retrieved).length).padEnd(10)} ${prompt.text}${prompt.cohort === 'aeo' ? '' : `  [${prompt.cohort}, ${prompt.type}]`}`);
}

const aeo = ok.filter((a) => a.cohort === 'aeo');
console.log(`\nAEO cohort only: call4me named in ${pct(aeo.filter((a) => a.mentioned).length, aeo.length)}, call4.me cited in ${pct(aeo.filter((a) => a.cited).length, aeo.length)}, retrieved-but-unnamed in ${aeo.filter((a) => a.retrieved && !a.mentioned).length}, nobody named in ${aeo.filter((a) => a.nobodyNamed).length} of ${aeo.length}`);
for (const words of ['buyer', 'category']) {
  const mine = aeo.filter((a) => a.words === words);
  if (mine.length === 0) continue;
  const s = summary(mine);
  console.log(`${words} words: named in ${pct(s.mentioned, s.answers)} (${s.mentioned}/${s.answers}), cited in ${pct(s.cited, s.answers)}, nobody named ${s.nobodyNamed}`);
}
console.log(`\nCompetitors named (answers): ${tally(ok.flatMap((a) => a.competitorsFirst)).slice(0, 20).map(([n, k]) => `${n} ${k}`).join(', ') || 'none'}`);

const unread = ok.filter((a) => a.retrieved && !a.mentioned);
if (unread.length) {
  console.log('\nIn the search results but not named (our page was in front of the model and the answer still left our name out):');
  for (const a of unread) console.log(`  ${a.id} run ${a.run}: ${a.ourUrls.slice(0, 2).join(' ')}`);
}
const branded = ok.filter((a) => a.cohort === 'branded');
if (branded.length) {
  console.log('\nBranded diagnostics (check every claim against the live site):');
  for (const a of branded) console.log(`  ${a.id} run ${a.run}: ${a.brandSentence ?? '(not named at all)'}`);
}

console.log(`\nMost cited domains (answers): ${tally(ok.flatMap((a) => a.domains)).slice(0, 15).map(([n, k]) => `${n} ${k}`).join(', ')}`);
for (const a of answers.filter((a) => a.error)) console.error(`failed (run ${a.run}) ${a.id}: ${a.error}`);

const at = new Date().toISOString();
const out = values.out ?? new URL(`../scratch/geo/${at.replace(/[:.]/g, '-')}.json`, import.meta.url).pathname;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({
  at, model: values.model, fingerprint, cohorts, summary: Object.fromEntries(cohorts.map((c) => [c, summary(ok.filter((a) => a.cohort === c))])),
  answers: answers.sort((a, b) => config.prompts.findIndex((p) => p.id === a.id) - config.prompts.findIndex((p) => p.id === b.id) || a.run - b.run),
}, null, 1));
console.log(`\nWrote ${out}`);
if (answers.length > ok.length) process.exitCode = 1;
