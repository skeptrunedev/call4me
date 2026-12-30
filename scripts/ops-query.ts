/**
 * Run one SQL statement (read from stdin) against production or the local D1, following the
 * database cutover mode for production, and print its result rows as JSON. Used by the operational
 * scripts and the signup watcher so they keep hitting whichever database serves production.
 *
 *   printf '%s' "$sql" | npx tsx scripts/ops-query.ts [--local] [--staging]
 */
import { cliD1 } from './d1-cli';
import { isWriteSql } from '../src/server/lib/db';

const flags = new Set(process.argv.slice(2));
const where = flags.has('--local') ? '--local' : '--remote';
const deployment = flags.has('--staging') ? 'staging' : 'production';
const sql = (await new Promise<string>((resolve, reject) => {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (data += chunk));
  process.stdin.on('end', () => resolve(data));
  process.stdin.on('error', reject);
})).trim();
if (!sql) throw new Error('ops-query reads SQL from stdin');
const db = cliD1(where, deployment) as D1Database & { exec?: (sql: string) => Promise<void> };
// Wrangler accepts multiple statements in one execute; Postgres needs them split or run as exec.
const hasMultiple = sql.replace(/'([^']|'')*'/g, '').includes(';');
if (!isWriteSql(sql) || !hasMultiple) {
  const { results } = await db.prepare(sql).all<unknown>();
  console.log(JSON.stringify(results));
} else {
  if (!db.exec) throw new Error('database adapter has no exec');
  await db.exec(sql);
  console.log('[]');
}
