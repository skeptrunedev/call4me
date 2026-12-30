/**
 * Apply the Postgres schema and optionally load a D1 snapshot into Postgres.
 *
 *   DATABASE_URL=postgres://... npm run db:migrate:pg -- --schema
 *   DATABASE_URL=postgres://... npm run db:migrate:pg -- --snapshot /tmp/callbay-snapshot.db
 *
 * The snapshot comes from `npm run d1:snapshot` (or the staging database with
 * `npm run d1:snapshot -- --database callbay-staging --out /tmp/callbay-staging.db`). Loading is a
 * full replacement: foreign keys and user triggers are disabled, every table is truncated, rows
 * are inserted from the SQLite copy, then constraints/triggers are restored and serial sequences
 * are advanced past the copied rows. The whole load runs in one Postgres transaction.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { Client } from 'pg';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    schema: { type: 'boolean', default: false },
    migrate: { type: 'boolean', default: false },
    snapshot: { type: 'string' },
    url: { type: 'string' },
  },
});

const url = values.url ?? process.env.DATABASE_URL ?? process.env.PG_URL;
if (!url) throw new Error('DATABASE_URL is required');
const client = new Client({ connectionString: url });
await client.connect();

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

if (values.schema) {
  await client.query(readFileSync(new URL('../postgres/schema.sql', import.meta.url), 'utf8'));
  await client.query(`CREATE TABLE IF NOT EXISTS pg_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  console.log('postgres schema applied');
}

if (values.migrate) {
  await client.query(`CREATE TABLE IF NOT EXISTS pg_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const applied = new Set((await client.query<{ name: string }>(`SELECT name FROM pg_migrations`)).rows.map((r) => r.name));
  const files = readdirSync(new URL('../postgres/migrations', import.meta.url)).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(new URL(`../postgres/migrations/${file}`, import.meta.url), 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query(`INSERT INTO pg_migrations (name) VALUES ($1)`, [file]);
      await client.query('COMMIT');
      console.log(`applied postgres migration ${file}`);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  }
}


interface PgColumn {
  table_name: string;
  column_name: string;
  data_type: string;
  udt_name: string;
  is_nullable: string;
  column_default: string | null;
}

function convert(value: unknown, column: PgColumn, where: string): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return Buffer.from(value);
  const type = column.data_type;
  const udt = column.udt_name;
  if (type === 'boolean') {
    if (value === true || value === 1 || value === '1' || value === 't' || value === 'true') return true;
    if (value === false || value === 0 || value === '0' || value === 'f' || value === 'false') return false;
    throw new Error(`${where}: cannot convert ${String(value)} to boolean`);
  }
  if (type === 'jsonb' || type === 'json') {
    if (typeof value !== 'string') return JSON.stringify(value);
    try {
      JSON.parse(value);
      return value;
    } catch {
      return JSON.stringify(value);
    }
  }
  if (type === 'timestamp with time zone' || type === 'timestamp without time zone' || type === 'date') {
    if (typeof value === 'number') {
      const ms = Math.abs(value) < 1e12 ? value * 1000 : value;
      return new Date(ms).toISOString();
    }
    if (typeof value === 'string' && /^-?\d+$/.test(value)) {
      const n = Number(value);
      const ms = Math.abs(n) < 1e12 ? n * 1000 : n;
      return new Date(ms).toISOString();
    }
    return value;
  }
  if (type === 'integer' || type === 'bigint' || type === 'smallint') {
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value;
  }
  if (udt === 'bytea') return value;
  return value;
}

async function loadSnapshot(file: string) {
  const local = new DatabaseSync(file, { readOnly: true });
  const hasMeta = local.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_snapshot'`).get();
  if (!hasMeta) throw new Error(`${file} was not made by npm run d1:snapshot`);
  const snapshotTables = (local.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('_snapshot', 'd1_migrations') ORDER BY name`).all() as { name: string }[]).map((r) => r.name);
  const pgTables = (await client.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'pg_migrations' ORDER BY table_name`)).rows.map((r) => r.table_name);
  const missingInSnapshot = pgTables.filter((t) => !snapshotTables.includes(t));
  const missingInPg = snapshotTables.filter((t) => !pgTables.includes(t));
  if (missingInSnapshot.length) throw new Error(`snapshot is missing tables: ${missingInSnapshot.join(', ')}`);
  if (missingInPg.length) throw new Error(`postgres is missing tables: ${missingInPg.join(', ')}`);

  const columns = (await client.query<PgColumn>(`SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`)).rows;
  const byTable = new Map<string, PgColumn[]>();
  for (const c of columns) {
    const list = byTable.get(c.table_name) ?? [];
    list.push(c);
    byTable.set(c.table_name, list);
  }

  const fks = (await client.query<{ table_name: string; conname: string; definition: string }>(
    `SELECT c.relname AS table_name, con.conname, pg_get_constraintdef(con.oid) AS definition
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE con.contype = 'f' AND n.nspname = 'public'
      ORDER BY c.relname, con.conname`,
  )).rows;

  const sequences = (await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND (is_identity = 'YES' OR column_default LIKE 'nextval(%')
      ORDER BY table_name, column_name`,
  )).rows;

  await client.query('BEGIN');
  try {
    for (const fk of fks) await client.query(`ALTER TABLE ${quote(fk.table_name)} DROP CONSTRAINT ${quote(fk.conname)}`);
    for (const table of pgTables) await client.query(`ALTER TABLE ${quote(table)} DISABLE TRIGGER USER`);
    await client.query(`TRUNCATE TABLE ${pgTables.map(quote).join(', ')} RESTART IDENTITY`);

    let total = 0;
    for (const table of pgTables) {
      const cols = byTable.get(table)!;
      const snapCols = (local.prepare(`PRAGMA table_info(${quote(table)})`).all() as { name: string }[]).map((r) => r.name);
      const selected = cols.filter((c) => snapCols.includes(c.column_name));
      const missing = cols.filter((c) => !snapCols.includes(c.column_name));
      const requiredMissing = missing.filter((c) => c.is_nullable === 'NO' && !c.column_default);
      if (requiredMissing.length) throw new Error(`${table}: postgres column(s) missing in snapshot with no default: ${requiredMissing.map((c) => c.column_name).join(', ')}`);
      if (missing.length) console.warn(`${table}: snapshot lacks ${missing.map((c) => c.column_name).join(', ')}; using postgres defaults`);
      const rows = local.prepare(`SELECT ${selected.map((c) => quote(c.column_name)).join(', ')} FROM ${quote(table)}`).all() as Record<string, unknown>[];
      const started = Date.now();
      const batchSize = Math.max(1, Math.min(200, Math.floor(8000 / Math.max(1, selected.length))));
      for (let i = 0; i < rows.length; i += batchSize) {
        const chunk = rows.slice(i, i + batchSize);
        const params: unknown[] = [];
        const tuples = chunk.map((row) => {
          const marks = selected.map((c) => {
            params.push(convert(row[c.column_name] as SQLInputValue, c, `${table}.${c.column_name}`));
            return `$${params.length}`;
          });
          return `(${marks.join(', ')})`;
        });
        await client.query(`INSERT INTO ${quote(table)} (${selected.map((c) => quote(c.column_name)).join(', ')}) VALUES ${tuples.join(', ')}`, params);
      }
      total += rows.length;
      console.log(`${table}: ${rows.length} rows (${Date.now() - started}ms)`);
    }

    for (const table of pgTables) await client.query(`ALTER TABLE ${quote(table)} ENABLE TRIGGER USER`);
    for (const fk of fks) await client.query(`ALTER TABLE ${quote(fk.table_name)} ADD CONSTRAINT ${quote(fk.conname)} ${fk.definition}`);
    for (const seq of sequences) {
      const max = await client.query(`SELECT MAX(${quote(seq.column_name)}) AS m, COUNT(*) AS n FROM ${quote(seq.table_name)}`);
      const row = max.rows[0] as { m: string | number | null; n: string | number };
      const value = row.m === null ? 1 : Number(row.m);
      await client.query(`SELECT setval(pg_get_serial_sequence($1, $2), $3, $4)`, [quote(seq.table_name), seq.column_name, value, row.m !== null]);
    }
    await client.query('COMMIT');
    console.log(`loaded ${total} rows from ${file} into ${pgTables.length} tables`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

if (values.snapshot) await loadSnapshot(values.snapshot);
await client.end();
