/**
 * The D1 binding's prepare/bind/first/all/run, over `wrangler d1 execute`, so a script can run
 * the same service code the Worker does (services/numbers.ts, services/accounts.ts) against the
 * remote database. Bound values are written into the statement as SQL literals: the CLI takes no
 * parameters. Both "?" and numbered "?N" placeholders are supported. Service SQL has no "?"
 * outside its placeholders, which is what makes this safe.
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

function d1ModeViaApi(): 'd1' | 'gate' | 'pg' | null {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) return null;
  try {
    const list = execFileSync('curl', ['-sf', '--max-time', '10', '-H', `Authorization: Bearer ${token}`, `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database?name=callbay`], { encoding: 'utf8' });
    const id = (JSON.parse(list) as { result?: { uuid: string; name: string }[] }).result?.find((d) => d.name === 'callbay')?.uuid;
    if (!id) return null;
    const body = JSON.stringify({ sql: `SELECT value FROM settings WHERE key = 'db_mode'`, params: [] });
    const out = execFileSync('curl', ['-sf', '--max-time', '10', '-H', `Authorization: Bearer ${token}`, '-H', 'content-type: application/json', '-X', 'POST', '--data-binary', '@-', `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${id}/raw`], { encoding: 'utf8', input: body });
    const rows = (JSON.parse(out) as { result?: { results?: { rows?: string[][] } }[] }).result?.[0]?.results?.rows ?? [];
    const value = rows[0]?.[0];
    return value === 'pg' || value === 'gate' || value === 'd1' ? value : 'd1';
  } catch {
    return null;
  }
}

function localModeOverride(): 'd1' | 'gate' | 'pg' | null {
  const fromEnv = process.env.CALL4ME_DB_MODE;
  if (fromEnv === 'd1' || fromEnv === 'gate' || fromEnv === 'pg') return fromEnv;
  const file = `${process.env.HOME ?? ''}/.config/callbay/db-mode`;
  if (existsSync(file)) {
    const value = readFileSync(file, 'utf8').trim();
    if (value === 'd1' || value === 'gate' || value === 'pg') return value;
  }
  return null;
}

function productionMode(): 'd1' | 'gate' | 'pg' {
  const local = localModeOverride();
  if (local) return local;
  const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const started = Date.now();
  for (;;) {
    const fromApi = d1ModeViaApi();
    let mode: 'd1' | 'gate' | 'pg';
    if (fromApi !== null) mode = fromApi;
    else {
      const row = wranglerQuery(['callbay'], '--remote', `SELECT value FROM settings WHERE key = 'db_mode'`).results[0] as { value?: string } | undefined;
      const value = row?.value ?? 'd1';
      mode = value === 'pg' || value === 'gate' ? value : 'd1';
    }
    if (mode === 'pg' || mode === 'd1') return mode;
    // During the cutover gate, ops scripts and watchers wait for the flip rather than writing to D1.
    if (Date.now() - started > 300_000) throw new Error('production database cutover gate is still closed; try again after the flip');
    sleep(1000);
  }
}

export function cliD1(where: '--remote' | '--local' = '--remote', deployment: Deployment = 'production'): D1Database {
  if (where === '--remote') {
    const mode = deployment === 'production' ? productionMode() : (loadDatabaseUrl('staging') ? 'pg' : 'd1');
    if (mode === 'pg') {
      const url = loadDatabaseUrl(deployment);
      if (!url) throw new Error(`${deployment} uses Postgres; set ${deployment === 'staging' ? 'STAGING_DATABASE_URL' : 'PRODUCTION_DATABASE_URL'} or put DATABASE_URL in ~/.config/callbay/pg-${deployment === 'staging' ? 'staging' : 'prod'}.env`);
      return postgresDatabase(new Pool({ connectionString: url, allowExitOnIdle: true }));
    }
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
