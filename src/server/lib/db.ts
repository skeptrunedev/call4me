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

// PostgreSQL int8 (OID 20) and numeric (OID 1700, which SUM(bigint) returns) arrive as strings by
// default; the app expects numbers for ms epochs, counts, cents and row ids.
types.setTypeParser(20, (value) => Number(value));
types.setTypeParser(1700, (value) => Number(value));

type QueryClient = Pick<Client, 'query'>;
type RawResult = { rows: Record<string, unknown>[]; fields: unknown[]; rowCount: number | null; command: string };
export interface DbBackend {
  query(sql: string, params: unknown[]): Promise<RawResult>;
  batchStatements(statements: { sql: string; args: unknown[] }[]): Promise<RawResult[]>;
  exec(sql: string): Promise<void>;
}

const pgAdapters = new WeakSet<object>();
const closeHooks = new WeakMap<object, () => Promise<void>>();

/** Close a Worker request adapter's lazily opened Postgres clients after the response is sent. */
export function closeDatabase(env: HyperdriveEnv): Promise<void> {
  const hooks: (() => Promise<void>)[] = [];
  const seen = new Set<object>();
  for (const db of [env.DB, env.DB_CACHED]) {
    if (!db || seen.has(db as object)) continue;
    seen.add(db as object);
    const hook = closeHooks.get(db as object);
    if (hook) hooks.push(hook);
  }
  return Promise.all(hooks.map((hook) => hook())).then(() => undefined);
}

/** Translate the SQLite spellings used by the app into PostgreSQL SQL. */
export function translateSql(sql: string, argsCount: number, bigints: ReadonlySet<number> = new Set()): string {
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
  out = out.replace(/\bjson_each\s*\(\s*([^()]+?)\s*\)/gi, (_m, expr: string) => `jsonb_array_elements_text((${expr})::jsonb)`);
  out = out.replace(/date\(\s*created_at\s*\/\s*1000\s*,\s*'unixepoch'\s*\)/gi, `to_char(to_timestamp(created_at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD')`);
  // SQLite helpers still used by ops scripts and the signup watcher.
  out = out.replace(/\binstr\s*\(/gi, 'strpos(');
  out = out.replace(/\bunixepoch\s*\(\s*\)/gi, 'floor(extract(epoch FROM now()))::bigint');
  out = out.replace(/\bMAX\s*\(\s*0\s*,/gi, 'GREATEST(0,');
  out = out.replace(/\bMIN\s*\(\s*0\s*,/gi, 'LEAST(0,');

  // SQLite INSERT OR IGNORE -> Postgres INSERT ... ON CONFLICT DO NOTHING.
  if (/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(out)) {
    out = out.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, 'INSERT INTO');
    if (!/\bON\s+CONFLICT\b/i.test(out)) {
      const returning = out.match(/\s+RETURNING\b/i);
      if (returning && returning.index !== undefined) out = out.slice(0, returning.index) + ' ON CONFLICT DO NOTHING' + out.slice(returning.index);
      else out = out.replace(/\s*;?\s*$/, (tail) => ' ON CONFLICT DO NOTHING' + (tail.includes(';') ? ';' : ''));
    }
  }

  // SQLite keeps an alias's case and Postgres folds an unquoted one to lowercase: `AS cardCustomer`
  // came back as row.cardcustomer, chargeOne read row.cardCustomer as undefined, and no auto top-up
  // charged from the cutover (Dec 30, 2026) on. Each mixed-case alias, and the statement's other bare
  // uses of it (ORDER BY, an outer query), is quoted. All capitals (CAST(x AS BIGINT)) is a type.
  const aliases = new Set([...out.matchAll(/\bAS\s+([A-Za-z_]\w*)/gi)].map((m) => m[1]).filter((name) => /[a-z]/.test(name) && /[A-Z]/.test(name)));
  const word = /\w+/y;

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
      result += bigints.has(n) ? `$${n}::bigint` : `$${n}`;
      continue;
    }
    if (aliases.size && /[A-Za-z_]/.test(ch) && !/[\w.]/.test(out[i - 1] ?? '')) {
      word.lastIndex = i;
      const name = word.exec(out)![0];
      result += aliases.has(name) ? `"${name}"` : name;
      i += name.length - 1;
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

const INT4_MAX = 2_147_483_647;

/**
 * Bound values past int4, as the 1-based placeholders that carry them. SQLite integers are 64-bit
 * and the app binds millisecond timestamps everywhere, but Postgres types an untyped parameter from
 * where it first appears: in `low_balance_refused_at > ?1 - ${FRESH_MS}` that is int4, so binding
 * Date.now() failed with "value ... is out of range for type integer" and the every-minute cron
 * jobs (auto top-ups, low-credit and low-balance emails, incoming-call emails) stopped at the
 * cutover (Dec 30, 2026). Casting those placeholders makes every use of the parameter bigint.
 */
function bigintParams(values: unknown[]): Set<number> {
  const wide = new Set<number>();
  values.forEach((v, i) => {
    if (typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) > INT4_MAX)) wide.add(i + 1);
  });
  return wide;
}

/** A D1 statement as Postgres runs it: translated SQL and its values. */
function toPostgres(sql: string, args: unknown[]): [string, unknown[]] {
  const values = normalizeArgs(args);
  return [translateSql(sql, values.length, bigintParams(values)), values];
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
      const result = await backend.query(...toPostgres(sql, args));
      return (result.rows[0] as T) ?? null;
    },
    all: async <T>() => {
      const result = await backend.query(...toPostgres(sql, args));
      const changes = /^(SELECT|SHOW)$/i.test(result.command) ? 0 : result.rowCount ?? 0;
      return { results: result.rows as T[], meta: { changes } };
    },
    run: async () => {
      const result = await backend.query(...toPostgres(sql, args));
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
  type Slot = { client: Client | null; queue: Promise<void>; active: number };
  const slots: Slot[] = [];
  // Promise.all groups in the services (call list + schedules, account page, balance) expect
  // parallel reads. A single pg Client serializes them, so keep a few lazy clients per request.
  const MAX_SLOTS = 3;

  async function ensureClient(slot: Slot): Promise<Client> {
    if (!slot.client) {
      const next = new Client({ connectionString });
      // A client whose connection broke ("Client has encountered a connection error and is not
      // queryable") never recovers. When the database restarted at 10:37 on Dec 30, 2026, a voice
      // session kept its dead client and every transcript and hold write after it failed.
      next.on('error', (err) => {
        // A client already ended (closeClient) can still report its socket closing ("This socket
        // has been closed"); that is its own close, not a lost connection.
        if (slot.client !== next) return;
        console.error('postgres connection lost', err.message);
        slot.client = null;
        void next.end().catch(() => {});
      });
      try {
        await next.connect();
      } catch (err) {
        void next.end().catch(() => {});
        throw err;
      }
      slot.client = next;
    }
    return slot.client;
  }

  async function endSlot(slot: Slot): Promise<void> {
    const old = slot.client;
    slot.client = null;
    if (old) await old.end().catch(() => {});
  }

  function newSlot(): Slot {
    const slot: Slot = { client: null, queue: Promise.resolve(), active: 0 };
    slots.push(slot);
    return slot;
  }

  function pickSlot(): Slot {
    const idle = slots.find((s) => s.active === 0);
    if (idle) return idle;
    if (slots.length < MAX_SLOTS) return newSlot();
    return slots.reduce((a, b) => (b.active < a.active ? b : a));
  }

  async function closeClient(): Promise<void> {
    // Wait until nothing is queued, counting queries queued while waiting. Work the response left
    // running (ctx.waitUntil, like the recap at hangup) queues its next query as its last returns,
    // and ending the client under it failed call_txko9b4nf7ccqgvf's recap with "Client was closed
    // and is not queryable" (Dec 30, 2026). A query queued after this opens a new client.
    for (;;) {
      const current = [...slots];
      const tails = current.map((s) => s.queue);
      await Promise.all(tails);
      if (current.length === slots.length && current.every((s, i) => s.active === 0 && s.queue === tails[i])) break;
    }
    const closing = slots.splice(0, slots.length);
    await Promise.all(closing.map((s) => endSlot(s)));
  }

  function run<T>(fn: (client: QueryClient) => Promise<T>): Promise<T> {
    if (isPool) return fn(source);
    const slot = pickSlot();
    slot.active++;
    const runNext = slot.queue
      .then(async () => {
        const c = await ensureClient(slot);
        try {
          return await fn(c);
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'ECONNRESET' || code === 'EPIPE' || code === '57P01' || /terminat|not queryable|connection error/i.test(String((err as Error).message))) {
            await endSlot(slot);
          }
          throw err;
        }
      })
      .finally(() => {
        slot.active--;
      });
    slot.queue = runNext.then(() => undefined, () => undefined);
    return runNext;
  }

  const backend: DbBackend = {
    query: (sql, params) => run(async (c) => toRaw(await c.query(sql, params as never[]))),
    batchStatements: (statements) =>
      run(async (c) => {
        await c.query('BEGIN');
        try {
          const results: RawResult[] = [];
          for (const st of statements) {
            const [text, values] = toPostgres(st.sql, st.args);
            results.push(toRaw(await c.query(text, values as never[])));
          }
          await c.query('COMMIT');
          return results;
        } catch (err) {
          await c.query('ROLLBACK').catch(() => {});
          throw err;
        }
      }),
    exec: async (sql) => {
      await run(async (c) => {
        await c.query(translateSql(sql, 0));
      });
    },
  };

  const adapter: D1Database = {
    prepare: (sql: string) => makeStatement(backend, sql) as unknown as D1PreparedStatement,
    batch: async (statements: D1PreparedStatement[]) => {
      const list = statements as unknown as { sql: string; args: unknown[] }[];
      const results = await backend.batchStatements(list.map((st) => ({ sql: st.sql, args: st.args ?? [] })));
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

  pgAdapters.add(adapter);
  if (!isPool) closeHooks.set(adapter, closeClient);
  return adapter;
}

type CutoverMode = 'd1' | 'gate' | 'pg';
const WRITE_SQL = /^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|VACUUM|ANALYZE)\b/i;
const READ_SQL = /^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*(SELECT|PRAGMA|EXPLAIN|SHOW|VALUES)\b/i;
export function isWriteSql(sql: string): boolean {
  if (READ_SQL.test(sql)) return false;
  if (/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*WITH\b/i.test(sql)) return /\b(INSERT|UPDATE|DELETE)\b/i.test(sql);
  return WRITE_SQL.test(sql);
}

type ControlledMeta = { mode: CutoverMode | null; raw: D1Database; pg: D1Database; conn: string };
const controlledMeta = new WeakMap<object, ControlledMeta>();
const GATE_TIMEOUT_MS = Number((globalThis as unknown as { CUTOVER_GATE_TIMEOUT_MS?: number }).CUTOVER_GATE_TIMEOUT_MS) || 420_000;

async function readModeFromD1(raw: D1Database): Promise<CutoverMode> {
  const row = await raw.prepare(`SELECT value FROM settings WHERE key = 'db_mode'`).first<{ value?: string }>();
  const value = row?.value;
  return value === 'pg' || value === 'gate' || value === 'd1' ? value : 'd1';
}

async function modeFor(meta: { mode: CutoverMode | null; raw: D1Database }): Promise<CutoverMode> {
  meta.mode = await readModeFromD1(meta.raw);
  return meta.mode;
}

async function targetFor(meta: ControlledMeta, write: boolean): Promise<D1Database> {
  let mode = await modeFor(meta);
  if (write && mode === 'gate') {
    const started = Date.now();
    while (mode === 'gate') {
      if (Date.now() - started > GATE_TIMEOUT_MS) throw new Error('database cutover gate has been holding writes for too long; try again in a moment');
      await new Promise((resolve) => setTimeout(resolve, 1000));
      mode = await readModeFromD1(meta.raw);
    }
  }
  return mode === 'pg' ? meta.pg : meta.raw;
}

/** A database that follows the D1 settings row `db_mode`: d1, gate (reads D1, writes wait) or pg. */
export function controlledDatabase(raw: D1Database, connectionString: string): D1Database {
  const pg = postgresDatabase(connectionString);
  const meta: ControlledMeta = { mode: null, raw, pg, conn: connectionString };
  const prepare = (sql: string, args: unknown[] = []) => ({
    sql,
    args,
    bind: (...next: unknown[]) => prepare(sql, next),
    first: async <T>() => {
      const target = await targetFor(meta, isWriteSql(sql));
      return target.prepare(sql).bind(...args).first<T>();
    },
    all: async <T>() => {
      const target = await targetFor(meta, isWriteSql(sql));
      return target.prepare(sql).bind(...args).all<T>();
    },
    run: async () => {
      const target = await targetFor(meta, true);
      return target.prepare(sql).bind(...args).run();
    },
  });
  const adapter = {
    prepare: (sql: string) => prepare(sql) as unknown as D1PreparedStatement,
    batch: async (statements: D1PreparedStatement[]) => {
      const list = statements as unknown as { sql: string; args: unknown[] }[];
      const write = list.some((s) => isWriteSql(s.sql));
      const target = await targetFor(meta, write);
      return target.batch(list.map((s) => target.prepare(s.sql).bind(...(s.args ?? []))));
    },
    exec: async (sql: string) => {
      const target = await targetFor(meta, isWriteSql(sql));
      return target.exec(sql);
    },
    withSession: () => adapter,
    getBookmark: () => null,
    dump: async () => {
      throw new Error('D1 dump is not available on Postgres');
    },
  } as unknown as D1Database;
  controlledMeta.set(adapter, meta);
  closeHooks.set(adapter, () => closeHooks.get(pg)?.() ?? Promise.resolve());
  return adapter;
}

/** Read the cutover mode once for a request before auth builds its database handle. */
export async function primeDatabase(env: HyperdriveEnv): Promise<CutoverMode | null> {
  if (!env.DB) return null;
  const meta = controlledMeta.get(env.DB as object);
  if (!meta) return null;
  return modeFor(meta);
}

/** Hold non-GET site requests while the cutover gate is closed; returns false if it timed out. */
export function cutoverMode(env: HyperdriveEnv): CutoverMode | null {
  if (!env.DB) return null;
  return controlledMeta.get(env.DB as object)?.mode ?? null;
}

export async function waitWritable(env: HyperdriveEnv): Promise<boolean> {
  if (!env.DB) return true;
  const meta = controlledMeta.get(env.DB as object);
  if (!meta) return true;
  const started = Date.now();
  while ((await readModeFromD1(meta.raw)) === 'gate') {
    if (Date.now() - started > GATE_TIMEOUT_MS) return false;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return true;
}

export interface HyperdriveEnv {
  HYPERDRIVE?: { connectionString?: string };
  /** Cache-enabled binding: stale-tolerant public reads only. */
  HYPERDRIVE_CACHED?: { connectionString?: string };
  DB?: D1Database;
  DB_CACHED?: D1Database;
}

/** The database binding for this invocation: Hyperdrive when configured, otherwise the D1 binding. */
export function databaseFor(env: HyperdriveEnv): D1Database {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (connectionString) return postgresDatabase(connectionString);
  if (!env.DB) throw new Error('no DB binding or HYPERDRIVE connection string configured');
  return env.DB;
}

/** The cache-enabled database for stale-tolerant public reads, falling back to the fresh one. */
export function cachedDatabase(env: HyperdriveEnv): D1Database {
  if (env.DB_CACHED) return env.DB_CACHED;
  if (env.DB) return env.DB;
  return databaseFor(env);
}

/** A copy of an environment with its DB binding replaced by the Postgres adapter when present. */
export function withPostgres<T extends HyperdriveEnv>(env: T): T {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) return env;
  const cachedConnection = env.HYPERDRIVE_CACHED?.connectionString;
  if (env.DB && (controlledMeta.has(env.DB as object) || pgAdapters.has(env.DB as object))) {
    if (!env.DB_CACHED && cachedConnection) return { ...env, DB_CACHED: postgresDatabase(cachedConnection) } as T;
    return env;
  }
  const cutover = (env as T & { CUTOVER_CONTROL?: string }).CUTOVER_CONTROL === '1' && !!env.DB;
  const DB = cutover ? controlledDatabase(env.DB!, connectionString) : postgresDatabase(connectionString);
  const DB_CACHED = cachedConnection ? postgresDatabase(cachedConnection) : env.DB_CACHED;
  return { ...env, DB, ...(DB_CACHED ? { DB_CACHED } : {}) } as T;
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
      let released = false;
      // A pg Client whose socket closes without an 'error' listener throws from the EventEmitter.
      // Closing our own client also reports "This socket has been closed" on Cloudflare sockets,
      // so only a connection that breaks before release is logged.
      client.on('error', (err) => {
        if (released) return;
        console.error('postgres auth connection lost', err.message);
      });
      await client.connect();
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
  if (connectionString) {
    const meta = env.DB ? controlledMeta.get(env.DB as object) : undefined;
    if (meta) return meta.mode === 'pg' ? authPool(meta.conn) : meta.raw;
    return authPool(connectionString);
  }
  if (!env.DB) throw new Error('no DB binding or HYPERDRIVE connection string configured');
  return env.DB;
}
