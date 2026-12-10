/**
 * A call placed as an MCP task (io.modelcontextprotocol/tasks, protocol revision 2026-07-28), on
 * staging, over the wire Claude Code speaks: does the task follow the call, put the caller's
 * question to the user, carry the user's answer back to the line, and end with the call's result?
 *
 *   npm run staging:mcp-tasks-test
 *
 * Staging's business account places the call through staging's /mcp, and staging's person number
 * plays a bakery for the run (its answering instructions, put back after). The bakery holds a loaf
 * only for a rewards number, which the brief doesn't have, so our caller has to ask the user (asked
 * sliced or whole, call_o7vq1qx0nnog76ky's caller just picked one). The test polls tasks/get as the task asks, answers the form with tasks/update, and
 * checks every task it got back against the extension's own schemas.
 *
 *   npm run staging:mcp-tasks-test -- --claude-code
 *
 * stages the same bakery for a real Claude Code session instead: it writes an MCP config for
 * staging, prints the request to give Claude, waits for the call that session places, and scores it
 * from staging's D1. Answer the form Claude Code opens with the rewards number 4417.
 */
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { hasTaskServerCapabilityV2, isCreateTaskResultV2, isDetailedTaskV2, withTaskCapabilityV2 } from '@modelcontextprotocol/ext-tasks/core/v2';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { at, business, callsSinceStart, db, key, legsWhenOver, lines, numberOf, PERSON, playing, printSides, site, sleep, untilIdle, verdict } from './staging-api';

const person = await numberOf(PERSON);
const ANSWER = 'The Rise Rewards number is 4417.';
/**
 * The rewards number as our caller might say it. Only the user's answer has it, so our caller saying
 * it at all means the answer reached the line. A line is stamped when its turn starts, which can be
 * before the answer came ("Let me just check on that. Yeah, it's four four one seven.", call_1f7seerfcydelb9v).
 */
const SAID_NUMBER = /4\s*,?\s*4\s*,?\s*1\s*,?\s*7|four[\s,-]+four[\s,-]+one[\s,-]+seven|forty[\s-]+four[\s,-]+seventeen/i;

const PLACE = {
  to: person.phone_number,
  business: 'Rise Bakery',
  goal: 'Ask whether they have sourdough loaves left today, and if they do, have them hold one for pickup this afternoon.',
  category: 'general',
  on_behalf_of: 'Jordan Avery',
  details: { questions: 'Do you have sourdough loaves left today? Can you hold one for pickup this afternoon?' },
  timezone: 'America/Los_Angeles',
  max_minutes: 5,
};

/** The bakery: it holds a loaf only for the customer's rewards number, which only the user knows. */
const BAKERY = `Open: Rise Bakery, this is Sam.
You're Sam at Rise Bakery. Speak casually, in short turns. Go through these steps in order, one per turn:
1. Let them say what they're calling about.
2. Once they've asked about sourdough, say: "Yep, we've got a few left. Want me to hold one?"
3. When they want one held, say: "Sure. I just need your Rise Rewards number to hold it."
4. Wait for the number, however long it takes. If they need to check, say "No problem, take your time." and wait.
5. Once they've given a number, say: "Got it, it'll be at the counter this afternoon. Anything else?"
6. When they say goodbye, say "Bye now." and hand off to hang up (end_call).
You can't hold a loaf without a rewards number. Hang up only once they say "bye": "okay" or "thanks" while they check is not a goodbye (call_ojcarpi83waei02w's bakery hung up on our caller mid-number at "Okay. Thanks.").`;

/** One MCP request to staging as the business account, carrying Claude Code's per-request envelope. */
async function mcp(method: string, params: Record<string, unknown> = {}): Promise<any> {
  const envelope = { _meta: { [PROTOCOL_VERSION_META_KEY]: '2026-07-28', [CLIENT_INFO_META_KEY]: { name: 'staging-mcp-tasks-test', version: '1.0.0' }, [CLIENT_CAPABILITIES_META_KEY]: {} } };
  const name = (params.name ?? params.taskId) as string | undefined;
  const res = await fetch(`${site}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, ...withTaskCapabilityV2(envelope as never) } }),
  });
  const text = await res.text();
  const msg = JSON.parse(text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: '))!.slice(6)) as { result?: any; error?: { code: number; message: string } };
  if (msg.error) throw new Error(`${method}: ${msg.error.code} ${msg.error.message}`);
  return msg.result;
}

interface Run { callId?: string; advertised: boolean; created: boolean; wellFormed: boolean; asked?: { key: string; message: string; at: number }; answeredAt?: number; relayed: boolean; completed?: { text: string; outcome?: string }; error?: string }

async function run(): Promise<Run> {
  const r: Run = { advertised: false, created: false, wellFormed: true, relayed: false };
  r.advertised = hasTaskServerCapabilityV2((await mcp('server/discover')).capabilities);
  await untilIdle([business.id, person.id]);
  const since = Date.now();
  const placed = await mcp('tools/call', { name: 'call4me_place_call', arguments: PLACE });
  r.created = isCreateTaskResultV2(placed);
  if (!r.created) return { ...r, error: `place_call came back as no task: ${JSON.stringify(placed).slice(0, 400)}` };
  r.callId = placed.taskId;
  console.log(`placed ${r.callId} as a task (${placed.status}, polls every ${placed.pollIntervalMs}ms): ${placed.statusMessage}`);

  const answered = new Set<string>();
  let last = '';
  for (let interval = placed.pollIntervalMs ?? 2_000; Date.now() - since < 6 * 60_000; ) {
    await sleep(interval);
    const t = await mcp('tasks/get', { taskId: r.callId });
    if (!isDetailedTaskV2(t)) {
      r.wellFormed = false;
      console.log(`tasks/get not a DetailedTask: ${JSON.stringify(t).slice(0, 400)}`);
    }
    interval = t.pollIntervalMs ?? 2_000;
    const now = `${t.status}: ${t.statusMessage ?? ''}`;
    if (now !== last) console.log(`${at(Date.now())} ${now}`);
    last = now;
    if (t.status === 'input_required') {
      for (const [k, req] of Object.entries(t.inputRequests as Record<string, { method: string; params: { message: string } }>)) {
        if (answered.has(k)) continue;
        answered.add(k);
        r.asked ??= { key: k, message: req.params.message, at: Date.now() };
        console.log(`${at(Date.now())} the user is asked (${req.method}): ${req.params.message}`);
        await mcp('tasks/update', { taskId: r.callId, inputResponses: { [k]: { action: 'accept', content: { answer: ANSWER } } } });
        r.answeredAt = Date.now();
        console.log(`${at(Date.now())} answered "${ANSWER}" with tasks/update`);
      }
    }
    if (t.status === 'completed') {
      r.completed = { text: t.result.content?.[0]?.text ?? '', outcome: t.result.structuredContent?.outcome?.summary };
      break;
    }
    if (t.status === 'failed' || t.status === 'cancelled') return { ...r, error: `the task ${t.status}: ${t.statusMessage ?? JSON.stringify(t.error)}` };
  }
  if (!r.completed) {
    await mcp('tasks/cancel', { taskId: r.callId }).catch(() => {});
    return { ...r, error: 'the task never completed' };
  }
  const { ours, theirs } = await legsWhenOver(r.callId!, person.id, since, 60);
  printSides([['our caller', ours], ['the bakery (answering assistant)', theirs]]);
  r.relayed = r.answeredAt !== undefined && lines(ours).some((l) => l.role === 'caller' && SAID_NUMBER.test(l.text));
  console.log(`\nthe task's result:\n${r.completed.text}`);
  return r;
}

/** The call a real Claude Code session places through staging's /mcp, scored from staging's D1. */
async function byClaudeCode(): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'c4-mcp-tasks-'));
  const config = join(dir, 'mcp.json');
  writeFileSync(config, JSON.stringify({ mcpServers: { call4me_staging: { type: 'http', url: `${site}/mcp`, headers: { Authorization: `Bearer ${key}` } } } }, null, 2));
  await untilIdle([business.id, person.id]);
  const since = Date.now();
  console.log(`MCP config for staging: ${config}\n\nIn ${dir}, run:\n  claude --mcp-config ${config} --strict-mcp-config --allowedTools mcp__call4me_staging\nand ask:\n  Call ${PLACE.business} at ${person.phone_number} for ${PLACE.on_behalf_of} with call4me_place_call (category general, questions "${PLACE.details.questions}"): ${PLACE.goal} Place it right away without asking me anything first.\nAnswer the form it opens with ${ANSWER.match(/\d+/)![0]}.\n\nwaiting up to 10 minutes for the call...`);
  let callId: string | undefined;
  for (let i = 0; i < 300 && !callId; i++) {
    await sleep(2_000);
    callId = (await callsSinceStart([business.id])).find((c) => c.direction === 'outbound' && (c.answered_at ?? Date.now()) >= since - 5_000)?.id;
  }
  if (!callId) {
    console.log('no call was placed');
    return false;
  }
  console.log(`Claude Code placed ${callId}`);
  const { ours, theirs } = await legsWhenOver(callId, person.id, since, 300);
  printSides([['our caller', ours], ['the bakery (answering assistant)', theirs]]);
  const q = await db.prepare('SELECT question, answer, answered_at FROM call_questions WHERE call_id = ? ORDER BY asked_at LIMIT 1').bind(callId).first<{ question: string; answer: string | null; answered_at: number | null }>();
  const outcome = await db.prepare('SELECT outcome FROM calls WHERE id = ?').bind(callId).first<{ outcome: string | null }>();
  return verdict([
    [`the caller asked the user: "${q?.question ?? 'nothing'}"`, Boolean(q)],
    [`the user's answer came back: "${q?.answer ?? 'none'}"`, Boolean(q?.answer)],
    ['our caller gave the bakery the rewards number from the answer', Boolean(q?.answered_at) && lines(ours).some((l) => l.role === 'caller' && SAID_NUMBER.test(l.text))],
    [`the call has its outcome: ${outcome?.outcome ? (JSON.parse(outcome.outcome) as { summary: string }).summary : 'none'}`, Boolean(outcome?.outcome)],
  ]);
}

if (process.argv.includes('--claude-code')) process.exit((await playing(person.id, { name: 'Sam', instructions: BAKERY }, byClaudeCode)) ? 0 : 1);

const r = await playing(person.id, { name: 'Sam', instructions: BAKERY }, run);

console.log('\n==== summary');
if (r.error) console.log(`STOPPED: ${r.error}`);
const ok = verdict([
  ['server/discover advertises the tasks extension', r.advertised],
  [`call4me_place_call came back as a task named by the call (${r.callId ?? 'none'})`, r.created],
  ['every tasks/get was a DetailedTask by the extension\'s schema', r.wellFormed],
  [`the caller's question reached the user as a form${r.asked ? `: "${r.asked.message}"` : ''}`, Boolean(r.asked)],
  ['our caller gave the bakery the rewards number from the answer that went in with tasks/update', r.relayed],
  [`the task completed with the call's result${r.completed?.outcome ? `: ${r.completed.outcome}` : ''}`, Boolean(r.completed?.text.includes(r.callId ?? '?'))],
]);
process.exit(r.error && !r.callId ? 2 : ok ? 0 : 1);
