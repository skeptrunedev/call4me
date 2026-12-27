import { Hono } from 'hono';
import { bearerAccount, bearerToken, looksLikeJwt } from '../lib/auth';
import { origin, sameOrigin, type AppContext, type AppEnv } from '../lib/context';
import { webhooksPath } from '../lib/webhook-schema';
import { callWebhooks, signingSecret, WebhookError } from '../services/call-webhooks';
import { webhookAccess } from '../services/webhook-access';
import { WebhooksPage, type WebhookDraft } from '../views/webhooks';

export const webhookApi = new Hono<AppEnv>();
const route = `${webhooksPath}/:id` as const;

// REST exposes full URLs and the new signing secret. OAuth apps use the MCP
// tools with a separate grant and redacted results instead.
webhookApi.use(webhooksPath + '/*', async (c, next) => {
  c.header('cache-control', 'private, no-store');
  const account = looksLikeJwt(bearerToken(c)) ? null : await bearerAccount(c);
  if (!account) {
    c.header('www-authenticate', 'Bearer');
    return c.json({ error: 'use your call4me API key to manage webhooks' }, 401);
  }
  await next();
});
webhookApi.onError((err, c) => {
  if (err instanceof WebhookError) return c.json({ error: err.message }, err.status);
  throw err;
});

const hooks = (c: AppContext) => callWebhooks(c.env, c.get('apiAccount'));
webhookApi.get(webhooksPath, async (c) => c.json({ webhooks: await hooks(c).list() }));
webhookApi.post(webhooksPath, async (c) => c.json(await hooks(c).create(await c.req.json().catch(() => null)), 201));
webhookApi.patch(route, async (c) => c.json(await hooks(c).update(c.req.param('id'), await c.req.json().catch(() => null))));
webhookApi.delete(route, async (c) => {
  await hooks(c).remove(c.req.param('id'));
  return c.body(null, 204);
});

export const webhookSettings = new Hono<AppEnv>();
const path = '/account/webhooks';
webhookSettings.use(path + '/*', async (c, next) => {
  c.header('cache-control', 'private, no-store');
  c.header('content-security-policy', "frame-ancestors 'none'; form-action 'self'");
  if (c.req.method === 'POST' && !sameOrigin(c)) return c.text('request origin is not allowed', 403);
  if (!c.get('account')) return c.redirect('/login?next=' + path, c.req.method === 'GET' ? 302 : 303);
  await next();
});

async function page(c: AppContext, error?: WebhookError, draft?: WebhookDraft) {
  const accountId = c.get('account')!.id;
  const [rows, apps] = await Promise.all([
    callWebhooks(c.env, accountId).list(),
    webhookAccess(c.env.DB, accountId, origin(c)).apps(),
  ]);
  const endpoints = await Promise.all(rows.map(async (w) => ({ ...w, secret: await signingSecret(c.env, w.id) })));
  return c.html(<WebhooksPage endpoints={endpoints} apps={apps} action={c.req.query('action')} changed={c.req.query('id')} error={error?.message} draft={draft} />, error?.status ?? 200);
}

webhookSettings.get(path, (c) => page(c));
webhookSettings.post(path, async (c) => {
  const form = await c.req.formData();
  const service = callWebhooks(c.env, c.get('account')!.id);
  const id = String(form.get('id') ?? '');
  const action = form.get('action');
  const url = String(form.get('url') ?? '').trim();
  const events = form.getAll('events').map(String);
  try {
    switch (action) {
      case 'allow':
      case 'revoke':
        await webhookAccess(c.env.DB, c.get('account')!.id, origin(c)).set(id, action === 'allow');
        return c.redirect(path + '#mcp', 303);
      case 'create':
        await service.create({ url, events });
        break;
      case 'update':
        await service.update(id, { events });
        break;
      case 'remove':
        await service.remove(id);
        break;
      case 'test':
        await service.test(id);
        break;
      default:
        throw new WebhookError('choose a webhook action.');
    }
    const target = action === 'test' || action === 'update' ? '&id=' + id + '#' + id : '';
    return c.redirect(path + '?action=' + action + target, 303);
  } catch (err) {
    if (err instanceof WebhookError) return page(c, err, action === 'create' || action === 'update' ? { id, url: url.slice(0, 2048), events } : undefined);
    throw err;
  }
});
