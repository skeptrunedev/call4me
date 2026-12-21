import { Hono } from 'hono';
import { z } from 'zod';
import { accounts, type Account } from '../services/accounts';
import { answerInput, callIdArg, placeCallInput } from '../lib/call-schema';
import { field, origin, sameOrigin, type AppContext, type AppEnv } from '../lib/context';
import { hmacHex, safeEqual } from '../lib/keys';
import { answerQuestion, followCall, hangUp, listCalls } from '../services/call-ops';
import { CallError } from '../services/calls';
import { placeCall, pricePerMinute } from '../services/dialer';
import { catalog } from '../services/intake';
import { NumberError, numbers } from '../services/numbers';
import { ProfileError } from '../services/profiles';
import { InstinctCallPage, InstinctHomePage, InstinctLoginPage, type InstinctCallDraft } from '../views/instinct';

/**
 * call4me for Instinct: a small signed-in website Instinct's own cloud browser can use with a
 * Vault login. Instinct has no supported custom MCP connector on accounts without the MCP-rollout
 * flag, and its agent refuses custom scripts that read secrets from Vault; it does sign in to a
 * website with a Vault login. The login username is the call4me account email and the password is
 * the account's API key (lib/keys.ts). The session cookie is signed with BETTER_AUTH_SECRET and
 * scoped to /instinct.
 */
export const instinct = new Hono<AppEnv>();

const COOKIE = 'call4me_instinct';
const COOKIE_MAX_AGE = 30 * 24 * 3600;
const intake = catalog('agents');
const placeInput = placeCallInput('agents');

function cookieOf(header: string | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

async function signedCookie(secret: string, accountId: string, exp: number): Promise<string> {
  const sig = await hmacHex(secret, `instinct:${accountId}:${exp}`);
  return `${accountId}.${exp}.${sig}`;
}

async function viewer(c: AppContext): Promise<Account | null> {
  const session = c.get('account');
  if (session) return session;
  const raw = cookieOf(c.req.header('cookie'), COOKIE);
  if (!raw) return null;
  const [id, exp, sig] = raw.split('.');
  if (!id || !exp || !sig || Number(exp) < Date.now()) return null;
  const want = await hmacHex(c.env.BETTER_AUTH_SECRET, `instinct:${id}:${exp}`);
  if (!safeEqual(sig, want)) return null;
  return accounts(c.env.DB).byId(id);
}

function setSessionCookie(c: AppContext, value: string, maxAge: number) {
  const secure = new URL(c.req.url).protocol === 'https:' ? '; Secure' : '';
  c.header('set-cookie', `${COOKIE}=${value}; Path=/instinct; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`, { append: true });
}

/** "key: value" lines or a JSON object, the two shapes a browser agent can write in the details box. */
function parseDetails(text: string): { value?: Record<string, string>; error?: string } {
  const t = text.trim();
  if (!t) return {};
  if (t.startsWith('{')) {
    try {
      const parsed = JSON.parse(t) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) out[k] = Array.isArray(v) ? v.join('\n') : String(v);
        return { value: out };
      }
    } catch {
      // fall through to the error below
    }
    return { error: 'details is not a valid JSON object' };
  }
  const out: Record<string, string> = {};
  for (const line of t.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    const i = s.search(/[:=]/);
    if (i <= 0) return { error: `details line needs "key: value": ${s.slice(0, 80)}` };
    out[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  }
  return { value: out };
}

function draftOf(form: FormData): InstinctCallDraft {
  return {
    to: field(form, 'to', 40),
    business: field(form, 'business', 120),
    goal: field(form, 'goal', 1500),
    category: field(form, 'category', 40),
    details: field(form, 'details', 4000),
    facts: field(form, 'facts', 3000),
    flexibility: field(form, 'flexibility', 1500),
  };
}

async function homePage(c: AppContext, account: Account, extra: { error?: string; draft?: InstinctCallDraft } = {}, status: 200 | 400 = 200) {
  const [balance, owned, listed] = await Promise.all([accounts(c.env.DB).balanceCents(account.id), numbers(c.env).views(account.id), listCalls(c.env, account.id, 10)]);
  return c.html(
    <InstinctHomePage
      account={account}
      balanceCents={balance}
      pricePerMinuteCents={pricePerMinute(c.env)}
      numbers={owned}
      calls={listed.calls}
      categories={intake.categories}
      {...extra}
    />,
    status,
  );
}

async function callPage(c: AppContext, account: Account, id: string, error?: string, status: 200 | 400 | 404 = 200) {
  const idCheck = callIdArg.safeParse(id);
  if (!idCheck.success) return c.notFound();
  try {
    const { call } = await followCall(c.env, account.id, idCheck.data, 0);
    if (!call) return c.notFound();
    return c.html(<InstinctCallPage call={call} error={error} />, status);
  } catch (err) {
    if (err instanceof CallError && err.status === 404) return c.notFound();
    throw err;
  }
}

instinct.use('*', async (c, next) => {
  c.header('cache-control', 'private, no-store');
  c.header('x-robots-tag', 'noindex, nofollow');
  await next();
});

instinct.get('/', async (c) => {
  const account = await viewer(c);
  if (!account) return c.html(<InstinctLoginPage />);
  return homePage(c, account);
});

instinct.post('/login', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const form = await c.req.formData();
  const username = field(form, 'username', 200);
  const password = field(form, 'password', 200);
  const account = await accounts(c.env.DB).byKey(password, c.env.BETTER_AUTH_SECRET);
  if (!account || account.email.toLowerCase() !== username.toLowerCase()) {
    return c.html(<InstinctLoginPage error="wrong username or API key" username={username} />, 401);
  }
  const exp = Date.now() + COOKIE_MAX_AGE * 1000;
  setSessionCookie(c, await signedCookie(c.env.BETTER_AUTH_SECRET, account.id, exp), COOKIE_MAX_AGE);
  return c.redirect('/instinct', 303);
});

instinct.post('/logout', (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  setSessionCookie(c, '', 0);
  return c.redirect('/instinct', 303);
});

instinct.post('/calls', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = await viewer(c);
  if (!account) return c.redirect('/instinct', 303);
  const form = await c.req.formData();
  const draft = draftOf(form);
  const details = parseDetails(draft.details ?? '');
  if (details.error) return homePage(c, account, { error: details.error, draft }, 400);
  const raw = {
    to: draft.to,
    business: draft.business,
    goal: draft.goal,
    category: draft.category,
    ...(details.value && Object.keys(details.value).length ? { details: details.value } : {}),
    ...(draft.facts ? { facts: draft.facts } : {}),
    ...(draft.flexibility ? { flexibility: draft.flexibility } : {}),
  };
  const input = placeInput.safeParse(raw);
  if (!input.success) return homePage(c, account, { error: z.prettifyError(input.error), draft }, 400);
  try {
    const row = await placeCall(c.env, origin(c), account, input.data, 'agents');
    return c.redirect(`/instinct/calls/${row.id}`, 303);
  } catch (err) {
    if (err instanceof CallError || err instanceof NumberError || err instanceof ProfileError) return homePage(c, account, { error: err.message, draft }, 400);
    throw err;
  }
});

instinct.get('/calls/:id', async (c) => {
  const account = await viewer(c);
  if (!account) return c.redirect('/instinct', 303);
  return callPage(c, account, c.req.param('id'));
});

instinct.post('/calls/:id/answer', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = await viewer(c);
  if (!account) return c.redirect('/instinct', 303);
  const form = await c.req.formData();
  const input = answerInput.safeParse({ question_id: field(form, 'question_id', 40), answer: field(form, 'answer', 1000) });
  if (!input.success) return callPage(c, account, c.req.param('id'), z.prettifyError(input.error), 400);
  try {
    await answerQuestion(c.env, account.id, c.req.param('id'), input.data.question_id, input.data.answer);
    return c.redirect(`/instinct/calls/${c.req.param('id')}`, 303);
  } catch (err) {
    if (err instanceof CallError || err instanceof ProfileError) return callPage(c, account, c.req.param('id'), err.message, 400);
    throw err;
  }
});

instinct.post('/calls/:id/hang-up', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = await viewer(c);
  if (!account) return c.redirect('/instinct', 303);
  try {
    await hangUp(c.env, account.id, c.req.param('id'));
    return c.redirect(`/instinct/calls/${c.req.param('id')}`, 303);
  } catch (err) {
    if (err instanceof CallError) return callPage(c, account, c.req.param('id'), err.message, 400);
    throw err;
  }
});

