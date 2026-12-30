/**
 * Verify a D1 snapshot against a Postgres database: exact row counts and a canonical SHA-256 over
 * every row, per table. Types are normalized so SQLite booleans/JSON strings and Postgres
 * booleans/JSONB/timestamptz compare equal. Exits non-zero on any mismatch.
 *
 *   DATABASE_URL=postgres://... npm run db:verify:pg -- --snapshot /tmp/callbay-prod.db
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Client } from 'pg';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { snapshot: { type: 'string' }, url: { type: 'string' } } });
if (!values.snapshot) throw new Error('--snapshot is required');
const url = values.url ?? process.env.DATABASE_URL ?? process.env.PG_URL;
if (!url) throw new Error('DATABASE_URL is required');
const local = new DatabaseSync(values.snapshot, { readOnly: true });
if (!local.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_snapshot'`).get()) throw new Error(`${values.snapshot} was not made by npm run d1:snapshot`);
const client = new Client({ connectionString: url });
await client.connect();

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
const snapTables = (local.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('_snapshot', 'd1_migrations') ORDER BY name`).all() as { name: string }[]).map((r) => r.name);
const pgTables = (await client.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'pg_migrations' ORDER BY table_name`)).rows.map((r) => r.table_name);
const pgColumns = (await client.query<{ table_name: string; column_name: string; data_type: string; udt_name: string }>(`SELECT table_name, column_name, data_type, udt_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`)).rows;
const colsByTable = new Map<string, typeof pgColumns>();
for (const c of pgColumns) {
  const list = colsByTable.get(c.table_name) ?? [];
  list.push(c);
  colsByTable.set(c.table_name, list);
}

function canonicalValue(value: unknown, type: string, udt: string): unknown {
  if (value === null || value === undefined) return type === 'jsonb' || type === 'json' ? 'null' : null;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (type === 'boolean') return value === true || value === 1 || value === '1' || value === 't' || value === 'true' ? 1 : 0;
  if (type === 'jsonb' || type === 'json') {
    let parsed: unknown = value;
    if (typeof value === 'string') {
      try {
        parsed = JSON.parse(value);
      } catch {
        return value;
      }
    }
    const sort = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(sort);
      if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]));
      return v;
    };
    return JSON.stringify(sort(parsed));
  }
  if (type === 'timestamp with time zone' || type === 'timestamp without time zone') {
    if (typeof value === 'number') {
      const ms = Math.abs(value) < 1e12 ? value * 1000 : value;
      return new Date(ms).toISOString();
    }
    if (typeof value === 'string' && /^-?\d+$/.test(value)) {
      const n = Number(value);
      const ms = Math.abs(n) < 1e12 ? n * 1000 : n;
      return new Date(ms).toISOString();
    }
    if (typeof value === 'string') {
      const d = new Date(value);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return value;
  }
  if (udt === 'int8' || udt === 'int4' || udt === 'int2' || udt === 'numeric') return Number(value);
  return typeof value === 'bigint' ? Number(value) : value;
}

async function hashRows(rows: Record<string, unknown>[], columns: { column_name: string; data_type: string; udt_name: string }[], table: string): Promise<string> {
  const hashes: string[] = [];
  for (const row of rows) {
    const vals = columns.map((c) => canonicalValue(row[c.column_name], c.data_type, c.udt_name));
    hashes.push(createHash('sha256').update(JSON.stringify(vals)).digest('hex'));
  }
  hashes.sort();
  const h = createHash('sha256');
  h.update(table);
  for (const x of hashes) h.update(x);
  return h.digest('hex');
}

let failed = 0;
for (const table of [...new Set([...snapTables, ...pgTables])].sort()) {
  if (!snapTables.includes(table) || !pgTables.includes(table)) {
    console.log(`MISSING ${table}: snapshot=${snapTables.includes(table)} postgres=${pgTables.includes(table)}`);
    failed++;
    continue;
  }
  const allPgCols = colsByTable.get(table)!;
  const snapCols = (local.prepare(`PRAGMA table_info(${quote(table)})`).all() as { name: string }[]).map((r) => r.name);
  const shared = allPgCols.filter((c) => snapCols.includes(c.column_name));
  if (!shared.length) {
    console.log(`SKIP ${table}: no shared columns`);
    continue;
  }
  const colSql = shared.map((c) => quote(c.column_name)).join(', ');
  const snapRows = local.prepare(`SELECT ${colSql} FROM ${quote(table)}`).all() as Record<string, unknown>[];
  const pgRows = (await client.query(`SELECT ${colSql} FROM ${quote(table)}`)).rows as Record<string, unknown>[];
  const snapHash = await hashRows(snapRows, shared, table);
  const pgHash = await hashRows(pgRows, shared, table);
  const ok = snapRows.length === pgRows.length && snapHash === pgHash;
  if (!ok) {
    failed++;
    console.log(`MISMATCH ${table}: snapshot=${snapRows.length} rows ${snapHash.slice(0, 12)}, postgres=${pgRows.length} rows ${pgHash.slice(0, 12)}`);
  } else {
    console.log(`ok ${table}: ${snapRows.length} rows`);
  }
}
await client.end();
if (failed) {
  console.error(`verification FAILED for ${failed} table(s)`);
  process.exit(1);
}
console.log(`verified ${snapTables.length} tables: counts and row hashes match`);
