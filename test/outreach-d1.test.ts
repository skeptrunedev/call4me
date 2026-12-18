import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outreachD1 } from '../scripts/outreach-d1.mjs';

/** What wrangler does when the request to D1 never got an answer: exit 1 with this on stdout. */
const fetchFailed = () => Object.assign(new Error('Command failed: npx wrangler d1 execute callbay'), { status: 1, stdout: '\n{\n  "error": {\n    "text": "fetch failed"\n  }\n}\n' });

function wrangler(outcomes: (Error | object[])[]) {
  const runs: string[][] = [];
  const exec = (_command: string, args: string[]) => {
    runs.push(args);
    const next = outcomes.shift();
    if (next === undefined || next instanceof Error) throw next ?? fetchFailed();
    return JSON.stringify([{ results: next }]);
  };
  return { exec, runs };
}

test('a read D1 did not answer is tried again after a pause, and a write is never repeated', () => {
  const { exec, runs } = wrangler([fetchFailed(), fetchFailed(), [{ n: 7 }]]);
  const waits: number[] = [];
  const warnings: string[] = [];
  const d1 = outreachD1({ exec, wait: (ms: number) => waits.push(ms), warn: (line: string) => warnings.push(line) });
  assert.deepEqual(d1.read('SELECT COUNT(*) AS n FROM outreach'), [{ n: 7 }]);
  assert.equal(runs.length, 3);
  assert.deepEqual(runs[0], ['wrangler', 'd1', 'execute', 'callbay', '--remote', '--json', '--command', 'SELECT COUNT(*) AS n FROM outreach']);
  assert.deepEqual(waits, [5_000, 15_000]);
  assert.match(warnings[0], /D1 read failed \(fetch failed\); trying again in 5s/);

  assert.throws(() => d1.write("UPDATE outreach SET status = 'sent' WHERE id = 'x'"), /Command failed/);
  assert.equal(runs.length, 4);
  assert.deepEqual(waits, [5_000, 15_000]);
});

test('a read that keeps failing fails after the last try, and --local reaches wrangler', () => {
  const { exec, runs } = wrangler([]);
  const waits: number[] = [];
  const d1 = outreachD1({ where: '--local', exec, wait: (ms: number) => waits.push(ms), warn: () => {} });
  assert.throws(() => d1.read('SELECT * FROM outreach'), /Command failed/);
  assert.equal(runs.length, 4);
  assert.deepEqual(waits, [5_000, 15_000, 45_000]);
  assert.ok(runs.every((args) => args[4] === '--local'));
});
