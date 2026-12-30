/**
 * The D1-shaped database handle for operational scripts. Production and staging remote scripts use
 * Postgres (the same schema and adapter the Workers use); local scripts and an explicit
 * `CALL4ME_DB_MODE=d1` override use the legacy D1 database over `wrangler d1 execute`.
 *
 * Bound values are written into D1 statements as SQL literals because the CLI takes no parameters.
 * Both "?" and numbered "?N" placeholders are supported. Service SQL has no "?" outside its
 * placeholders, which is what makes this safe.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { Pool } from 'pg';
import { postgresDatabase } from '../src/server/lib/db';

const literal = (v: unknown): string => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  return `'${String(v).replace(/'/g, "''")}'`;
};

function bindAll(sql: string, args: unknown[]): string {
  // "?NNN" takes the NNNth value (1-based), a bare "?" the next one, as in SQLite.
  let next = 0;
  let used = 0;
  const out = sql.replace(/\?(\d+)?/g, (_, n: string | undefined) => {
    const i = n ? Number(n) - 1 : next++;
    if (i >= args.length) throw new Error(`placeholder ${n ? `?${n}` : `#${i + 1}`} has no value in: ${sql}`);
    used = Math.max(used, i + 1);
    return literal(args[i]);
  });
  if (used !== args.length) throw new Error(`${args.length} values for ${used} placeholders in: ${sql}`);
  return out;
}

/** Production's database, or staging's (wrangler.staging.jsonc: its own D1, Telnyx app and test number). */
export type Deployment = 'production' | 'staging';

function loadDatabaseUrl(deployment: Deployment): string | undefined {
  const fromEnv = deployment === 'staging'
    ? process.env.STAGING_DATABASE_URL ?? process.env.DATABASE_URL
    : process.env.PRODUCTION_DATABASE_URL ?? process.env.DATABASE_URL;
  if (fromEnv?.startsWith('postgres')) return fromEnv;
  const file = `${process.env.HOME ?? ''}/.config/callbay/${deployment === 'staging' ? 'pg-staging.env' : 'pg-prod.env'}`;
  if (existsSync(file)) {
    const line = readFileSync(file, 'utf8').split('\n').find((l) => l.trim().startsWith('DATABASE_URL='));
    const value = line?.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '');
    if (value?.startsWith('postgres')) return value;
  }
  return undefined;
}

function wranglerQuery(target: string[], where: string, sql: string): { results: unknown[]; meta?: { changes?: number } } {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', ...target, where, '--json', '--command', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(out)[0] as { results: unknown[]; meta?: { changes?: number } };
}

/**
 * Production and staging remote scripts default to Postgres. D1 is frozen after the 2026-12-30
 * cutover; `CALL4ME_DB_MODE=d1` is the explicit escape hatch for deliberate D1 reads or emergency
 * work on the rollback copy, never a silent fallback when the Postgres URL is missing.
 */
function usePostgresRemote(): boolean {
  return process.env.CALL4ME_DB_MODE !== 'd1';
}

export function cliD1(where: '--remote' | '--local' = '--remote', deployment: Deployment = 'production'): D1Database {
  if (where === '--remote' && usePostgresRemote()) {
    const url = loadDatabaseUrl(deployment);
    if (!url) {
      throw new Error(
        `${deployment} uses Postgres; set ${deployment === 'staging' ? 'STAGING_DATABASE_URL' : 'PRODUCTION_DATABASE_URL'} or put DATABASE_URL in ~/.config/callbay/pg-${deployment === 'staging' ? 'staging' : 'prod'}.env (or set CALL4ME_DB_MODE=d1 to explicitly use the frozen D1 copy)`,
      );
    }
    return postgresDatabase(new Pool({ connectionString: url, allowExitOnIdle: true }));
  }
  const target = deployment === 'staging' ? ['callbay-staging', '-c', 'wrangler.staging.jsonc'] : ['callbay'];
  const execute = (sql: string) => wranglerQuery(target, where, sql);
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => (execute(bindAll(sql, args)).results[0] as T) ?? null,
    all: async <T>() => ({ results: execute(bindAll(sql, args)).results as T[] }),
    run: async () => ({ meta: { changes: execute(bindAll(sql, args)).meta?.changes ?? 0 } }),
  });
  const exec = async (sql: string) => {
    if (sql.length <= 50_000) { execute(sql); return; }
    const dir = mkdtempSync(join(tmpdir(), 'call4me-d1-'));
    const file = join(dir, 'query.sql');
    try {
      writeFileSync(file, sql, { mode: 0o600 });
      execFileSync('npx', ['wrangler', 'd1', 'execute', ...target, where, '--file', file], { stdio: 'inherit' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return {
    prepare: (sql: string) => statement(sql),
    exec,
  } as unknown as D1Database;
}

/** Where npm run d1:snapshot writes, and where reports look for it. */
export const SNAPSHOT_FILE = '/tmp/callbay-snapshot.db';

/**
 * The same binding over a snapshot from scripts/d1-snapshot.ts, read only, for reports heavy enough
 * to hold live calls' queries behind them on the real database. `startedAt` is when the copy began:
 * the snapshot holds everything written before it, so a report counts up to there and no later.
 */
export function snapshotD1(file: string, tables: string[]): { db: D1Database; startedAt: number } {
  const take = `npm run d1:snapshot -- ${tables.map((t) => `--table ${t}`).join(' ')}${file === SNAPSHOT_FILE ? '' : ` --out ${file}`}`;
  if (!existsSync(file)) throw new Error(`no snapshot at ${file}; take one with: ${take}`);
  const local = new DatabaseSync(file, { readOnly: true });
  const has = new Set(local.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((r) => r.name));
  const missing = tables.filter((t) => !has.has(t));
  if (!has.has('_snapshot') || missing.length) throw new Error(`${file} ${has.has('_snapshot') ? `has no ${missing.join(', ')}` : 'was not made by npm run d1:snapshot'}; take a new one with: ${take}`);
  const { started_at } = local.prepare('SELECT started_at FROM _snapshot').get() as { started_at: number };
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => (local.prepare(sql).get(...(args as SQLInputValue[])) as T | undefined) ?? null,
    all: async <T>() => ({ results: local.prepare(sql).all(...(args as SQLInputValue[])) as T[] }),
    run: async () => { throw new Error('a snapshot is read only'); },
  });
  return { db: { prepare: (sql: string) => statement(sql) } as unknown as D1Database, startedAt: started_at };
}
