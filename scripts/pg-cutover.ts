/**
 * Cutover control for the D1 -> Postgres migration.
 *
 * The production code deployed ahead of cutover reads the D1 `settings.db_mode` row:
 *   d1   - normal D1 (default when the row is absent)
 *   gate - reads continue on D1; writes wait in the Worker until the mode leaves gate
 *   pg   - all reads and writes go to Postgres
 *
 *   npm run pg:cutover -- status
 *   npm run pg:cutover -- gate
 *   npm run pg:cutover -- snapshot --out /tmp/cutover.db [--database callbay]
 *   npm run pg:cutover -- load --snapshot /tmp/cutover.db
 *   npm run pg:cutover -- verify --snapshot /tmp/cutover.db
 *   npm run pg:cutover -- flip
 *   npm run pg:cutover -- rollback
 *   npm run pg:cutover -- all --out /tmp/cutover.db [--database callbay]
 *
 * DATABASE_URL must point at the target Postgres database. For `all`, the target schema must
 * already exist (npm run db:migrate:pg -- --schema).
 */
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    snapshot: { type: 'string' },
    database: { type: 'string', default: 'callbay' },
    url: { type: 'string' },
  },
});
const command = positionals[0] ?? 'status';
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required');

async function d1Raw(sql: string, params: unknown[] = []): Promise<unknown[]> {
  const name = values.database ?? 'callbay';
  const list = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database?name=${encodeURIComponent(name)}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.json()) as any;
  const id = list.result?.find((d: any) => d.name === name)?.uuid;
  if (!id) throw new Error(`no D1 database named ${name}`);
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${id}/raw`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  }).then((r) => r.json()) as any;
  if (!res.success) throw new Error(`D1: ${JSON.stringify(res.errors)}`);
  return res.result?.[0]?.results?.rows ?? [];
}

async function getMode(): Promise<string> {
  const rows = await d1Raw(`SELECT value FROM settings WHERE key = 'db_mode'`) as unknown as string[][];
  return rows[0]?.[0] ?? 'd1';
}
async function setMode(mode: 'd1' | 'gate' | 'pg') {
  await d1Raw(`INSERT INTO settings (key, value, updated_at) VALUES ('db_mode', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, [mode, Date.now()]);
  if ((values.database ?? 'callbay') === 'callbay') {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = `${process.env.HOME ?? ''}/.config/callbay`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/db-mode`, mode + '\n', { mode: 0o600 });
  }
  console.log(`db_mode = ${mode}`);
}

function run(script: string, args: string[]) {
  console.log(`> tsx ${script} ${args.join(' ')}`);
  execFileSync('npx', ['tsx', script, ...args], { stdio: 'inherit', env: process.env });
}

if (command === 'status') {
  console.log(await getMode());
} else if (command === 'gate') {
  await setMode('gate');
} else if (command === 'flip') {
  await setMode('pg');
} else if (command === 'rollback') {
  await setMode('d1');
} else if (command === 'snapshot') {
  const out = values.out ?? '/tmp/cutover.db';
  run('scripts/d1-snapshot.ts', ['--fast', '--database', values.database!, '--out', out]);
} else if (command === 'load') {
  if (!values.snapshot) throw new Error('--snapshot is required');
  run('scripts/pg-migrate.ts', ['--snapshot', values.snapshot, ...(values.url ? ['--url', values.url] : [])]);
} else if (command === 'verify') {
  if (!values.snapshot) throw new Error('--snapshot is required');
  run('scripts/pg-verify.ts', ['--snapshot', values.snapshot, ...(values.url ? ['--url', values.url] : [])]);
} else if (command === 'all') {
  const out = values.out ?? '/tmp/cutover.db';
  const snapshot = values.snapshot ?? out;
  const started = Date.now();
  console.log('closing write gate...');
  await setMode('gate');
  try {
    await new Promise((r) => setTimeout(r, 2000));
    run('scripts/d1-snapshot.ts', ['--fast', '--database', values.database!, '--out', out]);
    run('scripts/pg-migrate.ts', ['--snapshot', snapshot, ...(values.url ? ['--url', values.url] : [])]);
    run('scripts/pg-verify.ts', ['--snapshot', snapshot, ...(values.url ? ['--url', values.url] : [])]);
    await setMode('pg');
    console.log(`cutover complete in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } catch (err) {
    console.error('cutover failed before flip; releasing writes back to d1');
    await setMode('d1');
    throw err;
  }
} else {
  throw new Error(`unknown command ${command}`);
}
