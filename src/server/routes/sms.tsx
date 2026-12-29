import { Hono } from 'hono';
import { field, sameOrigin, type AppContext, type AppEnv } from '../lib/context';
import { outlive } from '../lib/outlive';
import { OWN_TEXTS_PATH } from '../lib/text-schema';
import { numbers } from '../services/numbers';
import { smsConsent, SmsConsentError } from '../services/sms-consent';
import { confirmOptIn, textInboxes } from '../services/texts';
import { OwnTextsPage, SmsPage } from '../views/sms';

export const sms = new Hono<AppEnv>();

sms.use('/sms', async (c, next) => {
  c.header('cache-control', 'private, no-store');
  await next();
});
sms.use('/sms/*', async (c, next) => {
  c.header('cache-control', 'private, no-store');
  await next();
});

async function page(c: AppContext, error?: string) {
  const account = c.get('account');
  const [ownNumbers, consent] = account
    ? await Promise.all([numbers(c.env).ownViews(account.id), smsConsent(c.env.DB, 'alerts').current(account.id)])
    : [[], null];
  return c.html(<SmsPage signedIn={Boolean(account)} ownNumbers={ownNumbers} consent={consent} error={error} saved={c.req.query('saved') === '1'} />, error ? 400 : 200);
}

sms.get('/sms', (c) => page(c));
sms.post('/sms', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/sms', 303);
  const form = await c.req.formData();
  if (form.get('consent') !== 'on') return page(c, 'check the consent box to sign up for text alerts.');
  try {
    await smsConsent(c.env.DB, 'alerts').subscribe(account.id, field(form, 'phone_number', 40));
    return c.redirect('/sms?saved=1', 303);
  } catch (err) {
    if (err instanceof SmsConsentError) return page(c, err.message);
    throw err;
  }
});
sms.post('/sms/stop', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=/sms', 303);
  await smsConsent(c.env.DB, 'alerts').revoke(account.id);
  return c.redirect('/sms', 303);
});

// call4me texts on the owner's own phone: a separate program and consent from alerts.
async function ownPage(c: AppContext, error?: string) {
  const account = c.get('account');
  const [ownNumbers, consent, inboxes] = account
    ? await Promise.all([numbers(c.env).ownViews(account.id), smsConsent(c.env.DB, 'texts').current(account.id), textInboxes(c.env.DB, account.id)])
    : [[], null, []];
  const saved = c.req.query('saved');
  return c.html(<OwnTextsPage signedIn={Boolean(account)} ownNumbers={ownNumbers} consent={consent} inboxes={inboxes} error={error}
    saved={saved === '1' || saved === 'texted'} texted={saved === 'texted'} />, error ? 400 : 200);
}

sms.get(OWN_TEXTS_PATH, (c) => ownPage(c));
sms.post(OWN_TEXTS_PATH, async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=' + OWN_TEXTS_PATH, 303);
  const form = await c.req.formData();
  if (form.get('consent') !== 'on') return ownPage(c, 'check the consent box to get texts on your phone.');
  try {
    await smsConsent(c.env.DB, 'texts').subscribe(account.id, field(form, 'phone_number', 40));
  } catch (err) {
    if (err instanceof SmsConsentError) return ownPage(c, err.message);
    throw err;
  }
  // The opt in is saved by now, so it succeeds whether or not the confirmation can go out.
  const texted = await outlive(c.executionCtx, confirmOptIn(c.env, account.id).catch((err) => {
    console.error('opt in confirmation not sent', account.id, err instanceof Error ? err.message : String(err));
    return false;
  }));
  return c.redirect(OWN_TEXTS_PATH + (texted ? '?saved=texted' : '?saved=1'), 303);
});
sms.post(OWN_TEXTS_PATH + '/stop', async (c) => {
  if (!sameOrigin(c)) return c.text('request origin is not allowed', 403);
  const account = c.get('account');
  if (!account) return c.redirect('/login?next=' + OWN_TEXTS_PATH, 303);
  await smsConsent(c.env.DB, 'texts').revoke(account.id);
  return c.redirect(OWN_TEXTS_PATH, 303);
});
