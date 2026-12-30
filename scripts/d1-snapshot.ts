/**
 * A local SQLite copy of the production D1 database, for analytics that must not slow live calls.
 *
 * D1 runs one query at a time per database. A heavy report holds every live request behind it, and
 * `wrangler d1 export --remote` blocks all other requests until the whole export finishes. This
 * reads each table in small rowid pages over the D1 API instead: each page costs the database
 * milliseconds (tens at most), and live requests run in between. Rows written while the copy runs
 * may or may not be in it, so it is not a point-in-time snapshot: it holds everything written before
 * the copy started, which it records in a _snapshot table (snapshotD1 in d1-cli.ts reads it). Tables
 * and their indexes are copied; Cloudflare's internal tables are not.
 *
 *   npm run d1:snapshot                                     # every table, to /tmp/callbay-snapshot.db
 *   npm run d1:snapshot -- --table calls --table accounts   # just those tables
 *   npm run d1:snapshot -- --out /tmp/opencode/callbay.db   # somewhere else
 *   npm run d1:snapshot -- --fast --out /tmp/cutover.db      # no inter-page pause; cutover gate only
 *
 * The file holds customer data: delete it when you are done.
 */
import { chmodSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { SNAPSHOT_FILE } from './d1-cli';

const { values } = parseArgs({ options: { table: { type: 'string', multiple: true }, out: { type: 'string' }, database: { type: 'string', default: 'callbay' }, fast: { type: 'boolean', default: false } } });
const out = values.out ?? SNAPSHOT_FILE;
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required');

/** Response size a page aims for: a page outside it halves or doubles the next page's row count. */
const FAST = values.fast === true;
const PAGE_BYTES = FAST ? { min: 1024 * 1024, max: 4 * 1024 * 1024 } : { min: 256 * 1024, max: 1024 * 1024 };
const FIRST_PAGE_ROWS = FAST ? 1000 : 100;
const MAX_PAGE_ROWS = 5000;
/** Gap between pages, so live requests always find the database free. */
const PAUSE_MS = FAST ? 25 : 100;
const ROWID = '__snapshot_rowid';

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function api<T>(path: string, body?: unknown): Promise<{ result: T; bytes: number }> {
  let lastError = '';
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      const text = await response.text();
      const data = JSON.parse(text) as { success: boolean; errors: unknown; result: T };
      if (response.ok && data.success) return { result: data.result, bytes: text.length };
      lastError = `HTTP ${response.status}, ${JSON.stringify(data.errors)}`;
      if (response.status !== 429 && response.status < 500) break;
    } catch (err) {
      lastError = String(err);
    }
    const wait = Math.min(30_000, 2_000 * attempt);
    console.warn(`D1 ${path.split('/').at(-1)}: ${lastError}; retrying in ${wait / 1000}s (attempt ${attempt}/6)`);
    await sleep(wait);
  }
  throw new Error(`D1 ${path.split('/').at(-1)}: ${lastError}`);
}

const databaseName = values.database ?? 'callbay';
const { result: databases } = await api<{ uuid: string; name: string }[]>(`?name=${encodeURIComponent(databaseName)}`);
const databaseId = databases.find((d) => d.name === databaseName)?.uuid;
if (!databaseId) throw new Error(`no D1 database named ${databaseName} in this account`);

/** One statement over the raw endpoint: rows as arrays, in column order. */
async function query(sql: string, params: unknown[] = []) {
  const { result, bytes } = await api<{ results: { columns: string[]; rows: unknown[][] }; meta: { duration?: number } }[]>(`/${databaseId}/raw`, { sql, params });
  return { columns: result[0].results.columns, rows: result[0].results.rows, ms: result[0].meta.duration ?? 0, bytes };
}

const startedAt = Date.now();
const master = await query(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY type DESC, name`);
const schema = master.rows.map(([type, name, table, sql]) => ({ type: type as string, name: name as string, table: table as string, sql: sql as string }));
const wanted = values.table ?? schema.filter((s) => s.type === 'table').map((s) => s.name);
const missing = wanted.filter((t) => !schema.some((s) => s.type === 'table' && s.name === t));
if (missing.length) throw new Error(`no such table: ${missing.join(', ')}`);

const partial = `${out}.partial`;
rmSync(partial, { force: true });
// A copy of some tables, read at different moments, can't meet foreign keys: numbers references accounts.
const local = new DatabaseSync(partial, { enableForeignKeyConstraints: false });
chmodSync(partial, 0o600);

/** A blob comes back as an array of bytes. */
const cell = (v: unknown) => (Array.isArray(v) ? Uint8Array.from(v as number[]) : v) as string | number | null | Uint8Array;

for (const table of wanted) {
  local.exec(schema.find((s) => s.type === 'table' && s.name === table)!.sql);
  const started = Date.now();
  let after = Number.MIN_SAFE_INTEGER;
  let limit = FIRST_PAGE_ROWS;
  let rows = 0;
  let pages = 0;
  let slowest = 0;
  let insert: ReturnType<DatabaseSync['prepare']> | null = null;
  for (;;) {
    const page = await query(`SELECT rowid AS ${ROWID}, * FROM ${quote(table)} WHERE rowid > ? ORDER BY rowid LIMIT ${limit}`, [after]);
    pages++;
    slowest = Math.max(slowest, page.ms);
    if (page.rows.length) {
      const columns = page.columns.slice(1);
      insert ??= local.prepare(`INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
      local.exec('BEGIN');
      for (const row of page.rows) insert.run(...row.slice(1).map(cell));
      local.exec('COMMIT');
      rows += page.rows.length;
      after = page.rows.at(-1)![0] as number;
    }
    if (page.rows.length < limit) break;
    if (page.bytes > PAGE_BYTES.max) limit = Math.max(1, Math.floor(limit / 2));
    else if (page.bytes < PAGE_BYTES.min) limit = Math.min(MAX_PAGE_ROWS, limit * 2);
    await sleep(PAUSE_MS);
  }
  console.log(`${table}: ${rows} rows in ${pages} pages, ${((Date.now() - started) / 1000).toFixed(1)}s (slowest page ${slowest.toFixed(1)}ms of database time)`);
}

for (const index of schema.filter((s) => s.type === 'index' && wanted.includes(s.table))) local.exec(index.sql);
local.exec('CREATE TABLE _snapshot (started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL)');
local.prepare('INSERT INTO _snapshot VALUES (?, ?)').run(startedAt, Date.now());
local.close();
renameSync(partial, out);
console.log(`snapshot at ${out}. It holds customer data: delete it when you are done.`);
