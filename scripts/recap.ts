/**
 * Write a finished call's outcome again from its saved transcript, for when the recap at hangup
 * failed (routes/webhooks.ts writeRecap, e.g. the OpenAI account ran out of credits). Same
 * prompt and model as the live recap; clears the "recap failed" error once the outcome is saved.
 *
 *   npm run recap -- <call_id> [--local]
 *
 * Needs OPENAI_API_KEY in the environment (BACK_OFFICE_MODEL too, if the Worker sets one).
 * Refuses a call that already has an outcome.
 */
import { opsQuery } from './ops-db';
import type { Brief, CallRow, TranscriptLine } from '../src/server/services/calls';
import { summarizeCall, summaryPrompt } from '../src/server/services/summary';

const args = process.argv.slice(2);
const where = args.includes('--local') ? '--local' : '--remote';
const [callId] = args.filter((a) => a !== '--local');
if (!callId?.startsWith('call_')) {
  console.error('usage: npm run recap -- <call_id> [--local]');
  process.exit(1);
}
if (!process.env.OPENAI_API_KEY) {
  console.error('OPENAI_API_KEY is not set');
  process.exit(1);
}

const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;
function d1<T>(sql: string): T[] {
  return opsQuery<T>(where as '--local' | '--remote', sql);
}

const [row] = d1<CallRow>(`SELECT * FROM calls WHERE id = ${sqlString(callId)}`);
if (!row) {
  console.error(`no call ${callId}`);
  process.exit(1);
}
if (row.outcome) {
  console.error(`${callId} already has an outcome; not overwriting it`);
  process.exit(1);
}

const transcript = row.transcript ? (JSON.parse(row.transcript) as TranscriptLine[]) : [];
// As the live recap does (routes/webhooks.ts writeRecap, call-store.ts offeredTasks): an incoming
// call from a number no task went to was offered the account's open tasks, and is filed under the
// one its caller showed was theirs.
type Task = Pick<CallRow, 'id' | 'business' | 'goal'>;
const ids: string[] = row.direction === 'inbound' && !row.callback_for && row.callback_tasks ? JSON.parse(row.callback_tasks) : [];
const found = ids.length
  ? d1<Task>(`SELECT id, business, goal FROM calls WHERE account_id = ${sqlString(row.account_id)} AND purged_at IS NULL AND id IN (${ids.map(sqlString).join(', ')})`)
  : [];
const offered = ids.flatMap((id) => found.find((t) => t.id === id) ?? []);
const { outcome, task } = await summarizeCall(
  { OPENAI_API_KEY: process.env.OPENAI_API_KEY, BACK_OFFICE_MODEL: process.env.BACK_OFFICE_MODEL ?? '' },
  summaryPrompt(row, JSON.parse(row.brief) as Brief, transcript, offered),
  offered.length,
);
const filed = task ? offered[task - 1] : null;
const orNull = (v: string | null | undefined) => (v == null ? 'NULL' : sqlString(v));
d1(
  `UPDATE calls SET outcome = ${sqlString(JSON.stringify(outcome))},
     callback_for = COALESCE(${orNull(filed?.id)}, callback_for), business = COALESCE(${orNull(filed?.business)}, business),
     goal = COALESCE(${orNull(filed?.goal)}, goal),
     error = CASE WHEN error LIKE 'recap failed:%' THEN NULL ELSE error END
   WHERE id = ${sqlString(callId)} AND outcome IS NULL AND purged_at IS NULL`,
);
if (filed) console.log(`${callId}: filed under ${filed.id}`);
console.log(`${callId}: ${outcome.result}\n${outcome.summary}`);
