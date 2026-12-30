/**
 * Postgres support for the Workers, with a D1-compatible surface while the app migrates off D1.
 *
 * The services talk D1's prepare/bind/first/all/run/batch API with SQLite-flavoured SQL. This
 * adapter runs those same statements against Postgres through a Cloudflare Hyperdrive connection.
 * The handful of SQLite spellings are translated here (numbered ? placeholders, INSERT OR IGNORE,
 * json_extract/json_each/json_set and date(..., 'unixepoch')); everything else is ordinary SQL.
 *
 * Hyperdrive maintains the real connection pool, so Workers open a short-lived pg Client per
 * operation. Local tests can pass a pg Pool to reuse a connection instead.
 */
import { Client, Pool, types } from 'pg';

// PostgreSQL int8 (OID 20) normally arrives as a string; the app expects numbers for ms epochs,
// counts and row ids.
types.setTypeParser(20, (value) => Number(value));

type QueryClient = Pick<Client, 'query'>;
type RawResult = { rows: Record<string, unknown>[]; fields: unknown[]; rowCount: number | null; command: string };
export interface DbBackend {
  query(sql: string, params: unknown[]): Promise<RawResult>;
  batchStatements(statements: { sql: string; args: unknown[] }[]): Promise<RawResult[]>;
  exec(sql: string): Promise<void>;
}

/** Translate the SQLite spellings used by the app into PostgreSQL SQL. */
export function translateSql(sql: string, argsCount: number): string {
  let out = sql.replace(/\r\n/g, '\n');

  // JSON helpers. Keep these before the placeholder rewrite so they can still see ?N.
  out = out.replace(
    /json_set\(brief,\s*'\$\.updates',\s*json_insert\(COALESCE\(json_extract\(brief,\s*'\$\.updates'\),\s*'\[\]'\),\s*'\$\[#\]',\s*(\?\d*)\)\)/g,
    `jsonb_set(COALESCE(brief::jsonb, '{}'::jsonb), '{updates}', COALESCE(brief::jsonb -> 'updates', '[]'::jsonb) || jsonb_build_array(($1)::text), true)::text`,
  );
  out = out.replace(
    /json_extract\(\s*([^,]+?)\s*,\s*'\$\.([A-Za-z0-9_]+)'\s*\)\s*=\s*1\b/g,
    `((($1)::jsonb ->> '$2') IN ('true', '1'))`,
  );
  out = out.replace(
    /json_extract\(\s*([^,]+?)\s*,\s*'\$\.([A-Za-z0-9_]+)'\s*\)/g,
    `((($1)::jsonb ->> '$2'))`,
  );
  out = out.replace(/SELECT\s+value\s+FROM\s+json_each\(\s*([^()]+?)\s*\)/gi, (_m, expr: string) => `SELECT jsonb_array_elements_text((${expr})::jsonb) AS value`);
  out = out.replace(/date\(\s*created_at\s*\/\s*1000\s*,\s*'unixepoch'\s*\)/gi, `to_char(to_timestamp(created_at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD')`);

  // SQLite INSERT OR IGNORE -> Postgres INSERT ... ON CONFLICT DO NOTHING.
  if (/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(out)) {
    out = out.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, 'INSERT INTO');
    if (!/\bON\s+CONFLICT\b/i.test(out)) {
      const returning = out.match(/\s+RETURNING\b/i);
      if (returning && returning.index !== undefined) out = out.slice(0, returning.index) + ' ON CONFLICT DO NOTHING' + out.slice(returning.index);
      else out = out.replace(/\s*;?\s*$/, (tail) => ' ON CONFLICT DO NOTHING' + (tail.includes(';') ? ';' : ''));
    }
  }

  // ? and ?N -> $1, $2, ...
  let result = '';
  let inSingle = false;
  let inDouble = false;
  let next = 1;
  let max = 0;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inSingle) {
      result += ch;
      if (ch === "'" && out[i + 1] === "'") { result += out[++i]; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      result += ch;
      if (ch === '"' && out[i + 1] === '"') { result += out[++i]; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; result += ch; continue; }
    if (ch === '"') { inDouble = true; result += ch; continue; }
    if (ch === '?') {
      let n: number;
      const digits = out.slice(i + 1).match(/^\d+/);
      if (digits) {
        n = Number(digits[0]);
        i += digits[0].length;
      } else {
        n = Math.max(next, max + 1);
        next = n + 1;
      }
      max = Math.max(max, n);
      result += `$${n}`;
      continue;
    }
    result += ch;
  }
  if (max > argsCount) throw new Error(`SQL references $${max} but ${argsCount} values were bound: ${sql.slice(0, 200)}`);
  return result;
}

function normalizeArgs(args: unknown[]): unknown[] {
  return args.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

function toRaw(result: { rows: Record<string, unknown>[]; fields?: unknown[]; rowCount: number | null; command?: string }): RawResult {
  return { rows: result.rows ?? [], fields: result.fields ?? [], rowCount: result.rowCount, command: result.command ?? '' };
}

function makeStatement(backend: DbBackend, sql: string, args: unknown[] = []) {
  return {
    sql,
    args,
    bind: (...next: unknown[]) => makeStatement(backend, sql, next),
    first: async <T>() => {
      const result = await backend.query(translateSql(sql, args.length), normalizeArgs(args));
      return (result.rows[0] as T) ?? null;
    },
    all: async <T>() => {
      const result = await backend.query(translateSql(sql, args.length), normalizeArgs(args));
      const changes = /^(SELECT|SHOW)$/i.test(result.command) ? 0 : result.rowCount ?? 0;
      return { results: result.rows as T[], meta: { changes } };
    },
    run: async () => {
      const result = await backend.query(translateSql(sql, args.length), normalizeArgs(args));
      return { results: [], meta: { changes: result.rowCount ?? 0 } };
    },
  };
}

/**
 * A D1-shaped database over Postgres. `source` is either a connection string (Hyperdrive in
 * Workers; a fresh Client per operation) or a pg Pool (tests, long-lived local processes).
 */
export function postgresDatabase(source: string | Pool): D1Database {
  const isPool = source instanceof Pool;
  const connectionString = isPool ? '' : source;

  async function withClient<T>(fn: (client: QueryClient) => Promise<T>): Promise<T> {
    if (isPool) return fn(source);
    const client = new Client({ connectionString });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end().catch(() => {});
    }
  }

  const backend: DbBackend = {
    query: (sql, params) =>
      withClient(async (client) => toRaw(await client.query(sql, params as never[]))),
    batchStatements: (statements) =>
      withClient(async (client) => {
        await client.query('BEGIN');
        try {
          const results: RawResult[] = [];
          for (const s of statements) {
            results.push(toRaw(await client.query(translateSql(s.sql, s.args.length), normalizeArgs(s.args) as never[])));
          }
          await client.query('COMMIT');
          return results;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        }
      }),
    exec: async (sql) => {
      await withClient(async (client) => {
        await client.query(sql);
      });
    },
  };

  const adapter: D1Database = {
    prepare: (sql: string) => makeStatement(backend, sql) as unknown as D1PreparedStatement,
    batch: async (statements: D1PreparedStatement[]) => {
      const list = statements as unknown as { sql: string; args: unknown[] }[];
      const results = await backend.batchStatements(list.map((s) => ({ sql: s.sql, args: s.args ?? [] })));
      return results.map((r) => ({
        results: r.fields.length > 0 ? r.rows : [],
        meta: { changes: r.rowCount ?? 0 },
      }));
    },
    exec: (sql: string) => backend.exec(sql),
    withSession: () => session,
    getBookmark: () => null,
    dump: async () => {
      throw new Error('D1 dump is not available on Postgres');
    },
  } as unknown as D1Database;

  const session = {
    ...adapter,
    getBookmark: () => null,
  } as unknown as D1DatabaseSession;

  return adapter;
}

export interface HyperdriveEnv {
  HYPERDRIVE?: { connectionString?: string };
  DB?: D1Database;
}

/** The database binding for this invocation: Hyperdrive when configured, otherwise the D1 binding. */
export function databaseFor(env: HyperdriveEnv): D1Database {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (connectionString) return postgresDatabase(connectionString);
  if (!env.DB) throw new Error('no DB binding or HYPERDRIVE connection string configured');
  return env.DB;
}

/** A copy of an environment with its DB binding replaced by the Postgres adapter when present. */
export function withPostgres<T extends HyperdriveEnv>(env: T): T {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) return env;
  return { ...env, DB: postgresDatabase(connectionString) } as T;
}

type AuthPool = {
  connect: () => Promise<{ query: (sql: string, params?: unknown[]) => Promise<unknown>; release: () => void }>;
  options: { connectionString: string };
  Client: typeof Client;
  end: () => Promise<void>;
};

const authPools = new Map<string, AuthPool>();

/** A pg-pool-shaped handle for better-auth's Kysely adapter, opening a fresh Client per use. */
export function authPool(connectionString: string): AuthPool {
  let pool = authPools.get(connectionString);
  if (pool) return pool;
  pool = {
    options: { connectionString },
    Client,
    async connect() {
      const client = new Client({ connectionString });
      await client.connect();
      let released = false;
      return {
        query: (sql: string, params?: unknown[]) => client.query(sql, params as never[]),
        release: () => {
          if (released) return;
          released = true;
          void client.end().catch(() => {});
        },
      };
    },
    async end() {},
  };
  authPools.set(connectionString, pool);
  return pool;
}

/** The database handle for better-auth: the stable pool-like handle on Postgres, D1 otherwise. */
export function databaseForAuth(env: HyperdriveEnv): D1Database | AuthPool {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (connectionString) return authPool(connectionString);
  if (!env.DB) throw new Error('no DB binding or HYPERDRIVE connection string configured');
  return env.DB;
}
