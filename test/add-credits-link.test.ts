import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// The routes import the voice session, whose base class only exists on Workers.
const workerModule = `export class DurableObject {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: `data:text/javascript,${encodeURIComponent(workerModule)}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { addCreditsAccount, addCreditsPath } = await import('../src/server/services/drip');
const { pub } = await import('../src/server/routes/public');

const secret = 'test-secret';
const account = { id: 'acct123abc', email: 'test@example.com' };

// Just enough D1: the account lookup, no saved Stripe customer, the credits product already made
// in Stripe, and every write recorded.

// Stripe's API, answered locally: every request is recorded and a checkout session returned.
const stripeCalls: { url: string; body: string }[] = [];
let rejectedParameter: string | null = null;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith('https://api.stripe.com/')) return realFetch(input, init);
  stripeCalls.push({ url, body: String(init?.body ?? '') });
  if (url.includes('/v1/promotion_codes')) {
    const query = new URL(url).searchParams;
    const code = query.get('code');
    const coupon = (duration: string) => ({ id: `coupon_${duration}`, valid: true, duration });
    const data = !code && query.get('customer') === 'cus_lifetime'
      ? [{ id: 'promo_once', customer: 'cus_lifetime', promotion: { type: 'coupon', coupon: coupon('once') } }, { id: 'promo_forever', customer: 'cus_lifetime', promotion: { type: 'coupon', coupon: coupon('forever') } }]
      : code === 'GIFT50'
      ? [{ id: 'promo_gift', customer: null, customer_account: null }]
      : code === 'PERSONAL50' ? [{ id: 'promo_personal', customer: 'cus_existing', customer_account: 'acct_existing' }] : [];
    return new Response(JSON.stringify({ object: 'list', data, has_more: false, url: '/v1/promotion_codes' }), { headers: { 'content-type': 'application/json' } });
  }
  if (rejectedParameter) return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Stripe rejected the request', param: rejectedParameter } }), { status: 400, headers: { 'content-type': 'application/json' } });
  return new Response(JSON.stringify({ id: 'cs_test_1', object: 'checkout.session', url: 'https://checkout.stripe.com/c/cs_test_1' }), { headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

test('an add-credits link names its account and cannot be forged for another', async () => {
  const path = await addCreditsPath(secret, account.id);
  assert.match(path, /^\/add\/acct123abc-[0-9a-f]{16}$/);
  const code = path.slice('/add/'.length);
  assert.equal(await addCreditsAccount(secret, code), account.id);
  assert.equal(await addCreditsAccount(secret, code.replace('acct123abc', 'acct999zzz')), null);
  assert.equal(await addCreditsAccount(secret, code.slice(0, -1) + (code.endsWith('0') ? '1' : '0')), null);
  assert.equal(await addCreditsAccount('another-secret', code), null);
  assert.equal(await addCreditsAccount(secret, 'nodash'), null);
});
