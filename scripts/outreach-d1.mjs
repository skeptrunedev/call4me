import { execFileSync } from 'node:child_process';

/** Blocks for ms. The tracker's D1 calls are synchronous, like the wrangler process each one waits on. */
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** What went wrong, from wrangler's JSON error ("fetch failed" when D1 never answered) or the command's first line. */
const why = (error) => {
  try {
    return JSON.parse(error.stdout).error.text;
  } catch {
    return String(error.message).split('\n')[0];
  }
};

/**
 * The outreach tracker's D1, over `wrangler d1 execute`. A write runs once: one that failed in flight
 * may still have landed, and an insert run twice adds the person twice. A read is safe to repeat, so a
 * failed read is tried again after a pause, three times, before it fails: a network blip in the cap
 * check no longer ends a wave halfway through.
 */
export function outreachD1({ where = '--remote', exec = execFileSync, wait = pause, warn = console.error, retryDelays = [5_000, 15_000, 45_000] } = {}) {
  const run = (statement) => JSON.parse(exec('npx', ['wrangler', 'd1', 'execute', 'callbay', where, '--json', '--command', statement], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }))[0].results;
  return {
    write: run,
    read(statement) {
      for (const delay of retryDelays) {
        try {
          return run(statement);
        } catch (error) {
          warn(`D1 read failed (${why(error)}); trying again in ${delay / 1000}s`);
          wait(delay);
        }
      }
      return run(statement);
    },
  };
}
