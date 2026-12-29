import { Hono } from 'hono';
import { origin, sameOrigin, type AppContext, type AppEnv } from '../lib/context';
import { outlive } from '../lib/outlive';
import { bearerAccount, bearerToken, looksLikeJwt } from '../lib/auth';
import { idempotencyKeyOf } from '../lib/idempotency';
import { newToken } from '../lib/ids';
import { inboxesPath, listTextsInput, sendTextInput, textsPath } from '../lib/text-schema';
import { smsConsent } from '../services/sms-consent';
import { textAccess } from '../services/text-access';
import { listTextInboxes, listTexts, sendText, TextError, textPage, type TextDraft } from '../services/texts';
import { TextsPage } from '../views/texts';

export const textApi = new Hono<AppEnv>();
textApi.use(textsPath + '/*', async (c, next) => {
  c.header('cache-control', 'private, no-store');
  const account = looksLikeJwt(bearerToken(c)) ? null : await bearerAccount(c);
  if (!account) {
    c.header('www-authenticate', 'Bearer');
    return c.json({ error: 'use your call4me account API key to access texts' }, 401);
  }
  await next();
});
textApi.onError((err, c) => {
  if (err instanceof TextError) return c.json({ error: err.message }, err.status);
  throw err;
});
textApi.get(inboxesPath, async (c) => c.json(await listTextInboxes(c.env.DB, c.get('apiAccount'))));
textApi.get(textsPath, async (c) => {
  const query = c.req.query();
  const input = listTextsInput.safeParse({ ...query, limit: query.limit === undefined ? undefined : Number(query.limit) });
  if (!input.success) return c.json({ error: 'pass inbox_id and optionally thread_id, message_id, before, after or limit (1 to 50)' }, 400);
  return c.json(await listTexts(c.env, c.get('apiAccount'), input.data));
});
textApi.post(textsPath, async (c) => {
  const key = idempotencyKeyOf(c.req.header('idempotency-key'));
  if ('error' in key) return c.json({ error: key.error }, 400);
  const input = sendTextInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'send inbox_id, to and text. texts can only reply to a number that texted the inbox, or go to your own opted in phone' }, 400);
  const { inbox_id, to, text } = input.data;
  const result = await outlive(c.executionCtx, sendText(c.env, c.get('apiAccount'), inbox_id, { to, text }, key.key ?? newToken()));
  if (result.replayed) c.header('Idempotent-Replayed', 'true');
  return c.json(result.message, result.replayed ? 200 : 201);
});

export const texts = new Hono<AppEnv>();
const path = '/account/texts';

texts.use(path, async (c, next) => {
  c.header('cache-control', 'private, no-store');
  c.header('referrer-policy', 'same-origin');
  c.header('content-security-policy', "frame-ancestors 'none'; form-action 'self'; base-uri 'none'; default-src 'self'");
  if (c.req.method === 'POST' && !sameOrigin(c)) return c.text('request origin is not allowed', 403);
  if (!c.get('account')) return c.redirect('/login?next=' + path, c.req.method === 'GET' ? 302 : 303);
  await next();
});

texts.onError((err, c) => {
  if (err instanceof TextError) return c.text(err.message, err.status);
  throw err;
});

async function page(c: AppContext, error?: TextError, draft?: TextDraft) {
  const { inbox, thread, before } = c.req.query();
  const accountId = c.get('account')!.id;
  const [data, own] = await Promise.all([textPage(c.env, accountId, inbox, thread, before), smsConsent(c.env.DB, 'texts').current(accountId)]);
  const apps = data.inbox && !data.thread ? await textAccess(c.env.DB, accountId, origin(c), data.inbox.id).apps() : [];
  return c.html(<TextsPage {...data} apps={apps} ownPhone={own?.active ? own.phone_number : null} earlier={!!before} error={error?.message} draft={draft} />, error?.status ?? 200);
}

texts.get(path, (c) => page(c));
texts.post(path, async (c) => {
  const form = await c.req.formData();
  const inbox = c.req.query('inbox') ?? '';
  const action = form.get('action');
  if (action === 'read' || action === 'send' || action === 'revoke') {
    await textAccess(c.env.DB, c.get('account')!.id, origin(c), inbox).set(String(form.get('id') ?? ''), action);
    return c.redirect(`${path}?inbox=${encodeURIComponent(inbox)}#mcp`, 303);
  }
  if (action != null) return c.text('unknown action', 400);
  const nonce = String(form.get('nonce') ?? '');
  if (!/^[a-z0-9]{32}$/.test(nonce)) return c.text('reload the page before sending.', 400);
  const draft = { to: String(form.get('to') ?? '').trim(), text: String(form.get('text') ?? '').replace(/\r\n/g, '\n') };
  try {
    const { message } = await outlive(c.executionCtx, sendText(c.env, c.get('account')!.id, inbox, draft, nonce));
    return c.redirect(`${path}?inbox=${inbox}&thread=${message.thread_id}#latest`, 303);
  } catch (err) {
    if (err instanceof TextError && err.status !== 404) return page(c, err, draft);
    throw err;
  }
});
