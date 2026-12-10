import { acceptedContent, CLIENT_CAPABILITIES_META_KEY, inputRequired, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode, type CallToolResult, type InputRequest, type ServerContext, type ServerExtension } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Account } from '../services/accounts';
import { ACTIVE, CallError, calls, type CallRow, type Question, type TranscriptLine } from '../services/calls';
import { answerQuestion, callView, hangUp, type CallView } from '../services/call-ops';
import { answerInput } from '../lib/call-schema';

/**
 * call4me_place_call as an MCP task (the io.modelcontextprotocol/tasks extension, protocol revision
 * 2026-07-28). A client that declares the extension on its tools/call gets the call back as a task
 * whose id is the call's: it follows the call with tasks/get instead of polling call4me_get_call,
 * the caller's questions reach the user as elicitations they answer with tasks/update, and
 * tasks/cancel hangs up. The call's row is the task's state, so any request on any isolate sees it,
 * and each one is checked against the account it signed in as. A client without the extension gets
 * the plain result and polls, as before.
 */

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';

/** The tools whose calls become tasks: a phone call runs for minutes, far past a request. */
const TASK_TOOLS = new Set(['call4me_place_call']);

/**
 * How often the client checks on a live call. A question has the business waiting on the line
 * (the caller holds it for up to two minutes), so it can't sit unseen for the 10 to 30 seconds
 * suggested for long jobs.
 */
const LIVE_POLL_MS = 3_000;

/** What the user fills in for a caller's question: the same answer call4me_answer_question takes. */
const answerForm = z.object({ answer: answerInput.shape.answer });

const requiredTasks = () => new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });

/** Whether this request declared the tasks extension among its per-request client capabilities. */
function declaresTasks(ctx: ServerContext): boolean {
  const capabilities = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return Boolean(capabilities?.extensions && Object.hasOwn(capabilities.extensions, TASKS_EXTENSION));
}

const taskParams = z.looseObject({ taskId: z.string() });

/** The Task fields every answer about one carries. A call's row is kept for good, so its task never expires. */
function task(row: CallRow, questions: Question[]) {
  const transcript = row.transcript ? (JSON.parse(row.transcript) as TranscriptLine[]) : [];
  const updated = Math.max(row.created_at, row.answered_at ?? 0, row.ended_at ?? 0, transcript.at(-1)?.at ?? 0, ...questions.map((q) => q.answered_at ?? q.asked_at));
  return { taskId: row.id, createdAt: new Date(row.created_at).toISOString(), lastUpdatedAt: new Date(updated).toISOString(), ttlMs: null };
}

/** Where a call that hasn't finished stands, for the client's task list. */
function progress(v: CallView): string {
  if (v.status === 'queued' || v.status === 'dialing') return `ringing ${v.business} at ${v.number}`;
  if (v.status === 'in_progress') return `on the call with ${v.business}`;
  return `the call with ${v.business} ended; writing the recap`;
}

/** A question the caller asked mid-call, as the form the user answers it in. */
const askUser = (v: CallView, question: string): InputRequest =>
  inputRequired.elicit({ message: `${v.business} is waiting on the line. The caller asks: ${question}`, requestedSchema: answerForm });

export interface CallTasksDeps {
  env: Env;
  account: Account;
  /** A finished call as call4me_get_call words it, which is the task's result. */
  result: (v: CallView) => CallToolResult;
}

export function callTasks({ env, account, result }: CallTasksDeps): ServerExtension {
  const db = calls(env.DB);

  /** The task's call, only on the account this request signed in as: anything else is an unknown task. */
  async function load(ctx: ServerContext, taskId: string): Promise<{ row: CallRow; questions: Question[] }> {
    if (!declaresTasks(ctx)) throw requiredTasks();
    try {
      const row = await db.forAccount(account.id, taskId);
      return { row, questions: await db.questions(row.id) };
    } catch (err) {
      if (err instanceof CallError && err.status === 404) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Failed to retrieve task: no call ${taskId} on this account`);
      throw err;
    }
  }

  return {
    id: TASKS_EXTENSION,
    setup(ctx) {
      // A placed call answers as a task. A refusal ("Not calling yet") or a failure placed no call,
      // so it stays the plain result.
      ctx.use('tools/call', async (request, reqCtx, next) => {
        const placed = await next(request, reqCtx);
        const name = (request.params as { name?: unknown } | undefined)?.name;
        if (typeof name !== 'string' || !TASK_TOOLS.has(name) || !declaresTasks(reqCtx)) return placed;
        const v = (placed as CallToolResult).isError ? undefined : ((placed as CallToolResult).structuredContent as CallView | undefined);
        if (!v?.id) return placed;
        // placeCall has written the call's row, so tasks/get finds it from this moment on.
        return {
          resultType: 'task',
          taskId: v.id,
          createdAt: v.created_at,
          lastUpdatedAt: v.created_at,
          ttlMs: null,
          status: 'working',
          statusMessage: `calling ${v.business} at ${v.number} (${v.id}).${v.calling_number ? ` Your call4me number is ${v.calling_number}; show it to the user and ask them to save it as a contact if they haven't, so call screening doesn't answer in their place if they need to join.` : ''} The caller's questions go to the user as it asks them. Pass anything new the user says for the call with call4me_tell_caller.`,
          pollIntervalMs: LIVE_POLL_MS,
        };
      });

      ctx.setRequestHandler('tasks/get', { params: taskParams }, async ({ taskId }, reqCtx) => {
        const { row, questions } = await load(reqCtx, taskId);
        const base = task(row, questions);
        const v = callView(row, questions);
        if (v.finished) {
          const done = callView(row, questions, await db.callbacksFor(row.id));
          return { resultType: 'complete', ...base, status: 'completed', statusMessage: done.outcome?.summary ?? done.ended ?? done.status, result: result(done) };
        }
        if (v.open_questions.length) {
          return {
            resultType: 'complete',
            ...base,
            status: 'input_required',
            statusMessage: `${v.business} is waiting on the line for an answer`,
            pollIntervalMs: LIVE_POLL_MS,
            inputRequests: Object.fromEntries(v.open_questions.map((q) => [q.id, askUser(v, q.question)])),
          };
        }
        return { resultType: 'complete', ...base, status: 'working', statusMessage: progress(v), pollIntervalMs: LIVE_POLL_MS };
      });

      // Answers to the caller's open questions, by question id. A key that names no open question (one
      // answered meanwhile, or never asked) and a declined form change nothing: the caller goes on
      // without an answer after its wait, as it does when nobody answers.
      ctx.setRequestHandler('tasks/update', { params: taskParams }, async ({ taskId }, reqCtx) => {
        const { row, questions } = await load(reqCtx, taskId);
        for (const q of questions.filter((q) => !q.answer)) {
          const form = acceptedContent(reqCtx.mcpReq.inputResponses, q.id, answerForm);
          if (!form?.answer.trim()) continue;
          try {
            await answerQuestion(env, account.id, row.id, q.id, form.answer);
          } catch (err) {
            if (!(err instanceof CallError)) throw err; // the call ended, or the question was answered meanwhile
          }
        }
        return { resultType: 'complete' };
      });

      ctx.setRequestHandler('tasks/cancel', { params: taskParams }, async ({ taskId }, reqCtx) => {
        const { row } = await load(reqCtx, taskId);
        if (ACTIVE.includes(row.status)) {
          try {
            await hangUp(env, account.id, row.id);
          } catch (err) {
            if (!(err instanceof CallError)) throw err; // it ended meanwhile
          }
        }
        return { resultType: 'complete' };
      });
    },
  };
}
