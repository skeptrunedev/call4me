import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const queryScript = fileURLToPath(new URL('./ops-query.ts', import.meta.url));

/** Run one SQL statement against production (or local D1 with --local), following db_mode. */
export function opsQuery<T = Record<string, unknown>>(where: '--local' | '--remote', sql: string): T[] {
  const args = ['tsx', queryScript, ...(where === '--local' ? ['--local'] : [])];
  const out = execFileSync('npx', args, { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
  return JSON.parse(out) as T[];
}
