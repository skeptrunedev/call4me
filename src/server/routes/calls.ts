import { Hono } from 'hono';
import { z } from 'zod';
import { bearerAccount, bearerToken, looksLikeJwt } from '../lib/auth';
import { now } from '../lib/ids';
import {
  answerInput,
  balancePath,
  callAnswerPath,
  callIdArg,
  callConnectPath,
  callHangUpPath,
  callPath,
  callSteerPath,
  callsPath,
  categoryRequirementsPath,
  connectInput,
  followedIdArg,
  listBeforeInput,
  listLimitInput,
  placeCallInput,
  profileInput,
  profilePath,
  requirementsPath,
  scheduleCallInput,
  scheduledCallPath,
  scheduledCallsPath,
  scheduledIdArg,
  steerInput,
  waitSecondsInput,
} from '../lib/call-schema';
import { origin, type AppContext, type AppEnv } from '../lib/context';
import { fingerprintOf, idempotencyKeyOf, IdempotentReplay, type Idempotency } from '../lib/idempotency';
import { answerQuestion, balanceView, categoriesView, callView, connectPerson, followCall, followedView, hangUp, listCalls, listCallsByApiKey, profileView, requirementsView, saveProfile, steerCall } from '../services/call-ops';
import { CallError, type CallRow } from '../services/calls';
import { placeCall } from '../services/dialer';
import { outlive } from '../lib/outlive';
import { catalog } from '../services/intake';
import { ProfileError } from '../services/profiles';
import { NumberError } from '../services/numbers';
import { scheduledCalls, scheduledView, type ScheduledRow } from '../services/scheduled';

/** Calls, the balance and the caller profile over HTTP: the same operations as the MCP call tools. */
export const callRoutes = new Hono<AppEnv>();

const intake = catalog('agents');
const placeInput = placeCallInput('agents');
const scheduleInput = scheduleCallInput('agents');
const profileFields = profileInput('agents');

const route = (path: string) => path.replace(/\{(\w+)\}/g, ':$1');

async function signedIn(c: AppContext) {
  c.header('cache-control', 'private, no-store');
  const account = await bearerAccount(c);
  if (!account) c.header('www-authenticate', `Bearer resource_metadata="${origin(c)}/.well-known/oauth-protected-resource"`);
  return account;
}

const unauthorized = (c: AppContext) => c.json({ error: 'sign in with a call4me API key or OAuth access token' }, 401);

/** A refusal keeps its own status; "Not calling yet" (422) lists exactly what to ask the user. */
function failure(c: AppContext, err: unknown) {
  if (err instanceof CallError || err instanceof NumberError) return c.json({ error: err.message }, err.status as 400);
  if (err instanceof ProfileError) return c.json({ error: err.message }, 400);
  throw err;
}

/**
 * A retry under an Idempotency-Key already used: the same request gets what the first one made
 * (200, Idempotent-Replayed), and nothing new is placed; a different request is refused (422).
 */
function replayed<T, V extends object>(c: AppContext, replay: IdempotentReplay<T>, view: (row: T) => V) {
  if (!replay.sameRequest) return c.json({ error: replay.message }, 422);
  c.header('idempotent-replayed', 'true');
  return c.json(view(replay.row), 200);
}

/** The Idempotency-Key header with the parsed body's fingerprint: undefined without the header. */
async function idempotencyOf(key: string | null, input: unknown): Promise<Idempotency | undefined> {
  return key ? { key, fingerprint: await fingerprintOf(input) } : undefined;
}

/**
 * A request that doesn't validate gets zod's issues. A body checked against `schema` gets them led
 * by the names of any fields the schema doesn't know (never their values), so an agent that names
 * fields its own way learns which ones, not only what is missing. One POSTed /api/calls over 100
 * times in an hour (Nov 22, 2026), each told only that to, business and goal "received undefined".
 */
const invalid = (c: AppContext, error: z.ZodError, raw?: unknown, schema?: z.ZodObject) => {
  const unknown = schema && raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.keys(raw).filter((k) => !Object.hasOwn(schema.shape, k)) : [];
  const lead = unknown.length ? `unrecognized fields: ${unknown.slice(0, 10).map((k) => k.slice(0, 40)).join(', ')}. ` : '';
  return c.json({ error: `${lead}${z.prettifyError(error)}` }, 400);
};
const badId = (c: AppContext) => c.json({ error: 'invalid id' }, 400);
const waitQuery = z.object({ wait_seconds: waitSecondsInput });
const body = (c: AppContext) => c.req.json().catch(() => null);

/**
 * Other names REST clients send for a category, answered as the category they mean. Soma
 * Insurance's client asks for "doctor" first and, until Dec 28, 2026, got a 404 before retrying
 * "medical". Kept here rather than in services/intake.ts: the voice worker bundles that file, so a
 * change there redeploys voice and holds new calls for minutes.
 */
const CATEGORY_ALIASES: Readonly<Record<string, string>> = { doctor: 'medical' };
const canonicalCategory = (slug: string) => CATEGORY_ALIASES[slug] ?? slug;

/** A call's body with its category under the slug it names, so an alias ("doctor") places that kind of call. */
async function callBody(c: AppContext): Promise<unknown> {
  const raw: unknown = await body(c);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const { category } = raw as { category?: unknown };
  return typeof category === 'string' ? { ...raw, category: canonicalCategory(category) } : raw;
}

callRoutes.get(balancePath, async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  return c.json(await balanceView(c.env, account));
});

callRoutes.get(requirementsPath, async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  return c.json(categoriesView(intake));
});

callRoutes.get(route(categoryRequirementsPath), async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  const category = c.req.param('category');
  if (!category) return badId(c);
  try {
    return c.json(await requirementsView(c.env, intake, account.id, canonicalCategory(category)));
  } catch (err) {
    return failure(c, err);
  }
});

callRoutes.get(profilePath, async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  return c.json(await profileView(c.env, intake, account.id));
});

callRoutes.patch(profilePath, async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  const raw = await body(c);
  const input = profileFields.safeParse(raw);
  if (!input.success) return invalid(c, input.error, raw, profileFields);
  try {
    return c.json(await saveProfile(c.env, intake, account.id, input.data));
  } catch (err) {
    return failure(c, err);
  }
});

callRoutes.get(callsPath, async (c) => {
  c.header('cache-control', 'private, no-store');
  const limit = listLimitInput('agents').safeParse(c.req.query('limit') === undefined ? undefined : Number(c.req.query('limit')));
  const before = listBeforeInput.safeParse(c.req.query('before'));
  const token = bearerToken(c);
  if (token && !looksLikeJwt(token)) {
    if (!limit.success) {
      const account = await signedIn(c);
      if (!account) return unauthorized(c);
      return invalid(c, limit.error);
    }
    if (!before.success) {
      const account = await signedIn(c);
      if (!account) return unauthorized(c);
      return invalid(c, before.error);
    }
    try {
      const result = await listCallsByApiKey(c.env, token, limit.data, before.data);
      if (!result) {
        c.header('www-authenticate', `Bearer resource_metadata="${origin(c)}/.well-known/oauth-protected-resource"`);
        return unauthorized(c);
      }
      c.set('apiAccount', result.accountId);
      return c.json({ calls: result.calls.map((v) => ({ ...v, transcript: undefined })), scheduled: result.scheduled, next_before: result.next_before });
    } catch (err) {
      return failure(c, err);
    }
  }
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  if (!limit.success) return invalid(c, limit.error);
  if (!before.success) return invalid(c, before.error);
  try {
    const { calls, scheduled, next_before } = await listCalls(c.env, account.id, limit.data, before.data);
    return c.json({ calls: calls.map((v) => ({ ...v, transcript: undefined })), scheduled, next_before });
  } catch (err) {
    return failure(c, err);
  }
});

callRoutes.post(callsPath, async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  const key = idempotencyKeyOf(c.req.header('idempotency-key'));
  if ('error' in key) return c.json({ error: key.error }, 400);
  const raw = await callBody(c);
  const input = placeInput.safeParse(raw);
  if (!input.success) return invalid(c, input.error, raw, placeInput);
  try {
    const idempotency = await idempotencyOf(key.key, input.data);
    return c.json(callView(await outlive(c.executionCtx, placeCall(c.env, origin(c), account, input.data, 'agents', { idempotency, channel: 'api' })), []), 201);
  } catch (err) {
    if (err instanceof IdempotentReplay) return replayed(c, err as IdempotentReplay<CallRow>, (row) => callView(row, []));
    return failure(c, err);
  }
});

callRoutes.get(route(callPath), async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  const id = followedIdArg.safeParse(c.req.param('call_id'));
  if (!id.success) return badId(c);
  // In an object, so a bad value's error names the parameter: an agent sent wait_seconds=--full and
  // was told only "expected number, received NaN" (Dec 15).
  const waitArg = c.req.query('wait_seconds');
  const wait = waitQuery.safeParse({ wait_seconds: waitArg === undefined ? undefined : Number(waitArg) });
  if (!wait.success) return invalid(c, wait.error);
  try {
    return c.json(followedView(await followCall(c.env, account.id, id.data, wait.data.wait_seconds)));
  } catch (err) {
    return failure(c, err);
  }
});

callRoutes.post(route(callAnswerPath), async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  const id = callIdArg.safeParse(c.req.param('call_id'));
  if (!id.success) return badId(c);
  const input = answerInput.safeParse(await body(c));
  if (!input.success) return invalid(c, input.error);
  try {
    return c.json(await answerQuestion(c.env, account.id, id.data, input.data.question_id, input.data.answer));
  } catch (err) {
    return failure(c, err);
  }
});

callRoutes.post(route(callSteerPath), async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  const id = callIdArg.safeParse(c.req.param('call_id'));
  if (!id.success) return badId(c);
  const input = steerInput.safeParse(await body(c));
  if (!input.success) return invalid(c, input.error);
  try {
    return c.json(await steerCall(c.env, account.id, id.data, input.data.message));
  } catch (err) {
    return failure(c, err);
  }
});

callRoutes.post(route(callConnectPath), async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  const id = callIdArg.safeParse(c.req.param('call_id'));
  if (!id.success) return badId(c);
  const input = connectInput.safeParse((await body(c)) ?? {});
  if (!input.success) return invalid(c, input.error);
  try {
    return c.json(await connectPerson(c.env, account.id, id.data, input.data));
  } catch (err) {
    return failure(c, err);
  }
});

callRoutes.post(route(callHangUpPath), async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  const id = callIdArg.safeParse(c.req.param('call_id'));
  if (!id.success) return badId(c);
  try {
    return c.json(await hangUp(c.env, account.id, id.data));
  } catch (err) {
    return failure(c, err);
  }
});

callRoutes.post(scheduledCallsPath, async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  const key = idempotencyKeyOf(c.req.header('idempotency-key'));
  if ('error' in key) return c.json({ error: key.error }, 400);
  const raw = await callBody(c);
  const input = scheduleInput.safeParse(raw);
  if (!input.success) return invalid(c, input.error, raw, scheduleInput);
  const { call_at, ...call } = input.data;
  try {
    const idempotency = await idempotencyOf(key.key, input.data);
    return c.json(scheduledView(await scheduledCalls(c.env.DB).schedule(account, call, call_at, 'agents', now(), idempotency)), 201);
  } catch (err) {
    if (err instanceof IdempotentReplay) return replayed(c, err as IdempotentReplay<ScheduledRow>, scheduledView);
    return failure(c, err);
  }
});

callRoutes.delete(route(scheduledCallPath), async (c) => {
  const account = await signedIn(c);
  if (!account) return unauthorized(c);
  const id = scheduledIdArg.safeParse(c.req.param('scheduled_id'));
  if (!id.success) return badId(c);
  try {
    return c.json(scheduledView(await scheduledCalls(c.env.DB).cancel(account.id, id.data)));
  } catch (err) {
    return failure(c, err);
  }
});
