import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { CODE_ATTEMPTS, VERIFICATIONS_PER_DAY } from '../src/server/lib/number-schema';
import { checkDialable } from '../src/server/lib/phone';
import type { Account } from '../src/server/services/accounts';
import { NumberError, numbers, ownNumberCaveat } from '../src/server/services/numbers';
import { d1 } from './sqlite-d1';

/** Telnyx as these tests need it: which numbers it lists as verified, the codes it sent, and every request. */
const carrier = { verified: new Set<string>(), codes: new Map<string, string>(), requests: [] as { method: string; path: string; body: Record<string, unknown> | null }[] };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = decodeURIComponent(url.pathname.replace(/^\/v2/, ''));
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
  const method = init?.method ?? 'GET';
  carrier.requests.push({ method, path, body });
  const number = /^\/verified_numbers\/([^/]+)/.exec(path)?.[1];
  if (method === 'GET' && number) return carrier.verified.has(number) || carrier.codes.has(number) ? json(200, { data: { phone_number: number, verified_at: carrier.verified.has(number) ? '2026-10-01T00:00:00' : null } }) : json(404, { errors: [{ code: '10005' }] });
  if (method === 'POST' && path === '/verified_numbers') {
    carrier.codes.set(body!.phone_number as string, '123456');
    return json(200, { phone_number: body!.phone_number, verification_method: body!.verification_method });
  }
  if (method === 'POST' && number && path.endsWith('/actions/verify')) {
    if (carrier.codes.get(number) !== body!.verification_code) return json(422, { errors: [{ code: '10027', detail: 'Invalid verification code' }] });
    carrier.verified.add(number);
    return json(200, { data: { phone_number: number, verified_at: '2026-10-01T00:00:00' } });
  }
  if (method === 'DELETE' && number) return carrier.verified.delete(number) ? json(200, { data: { phone_number: number } }) : json(404, { errors: [{ code: '10005' }] });
  throw new Error(`unexpected carrier request ${method} ${path}`);
}) as typeof fetch;

const alice = { id: 'acct_alice' } as Account;
const bob = { id: 'acct_bob' } as Account;
const mine = '+12025550123';
let env: Env;

beforeEach(() => {
  env = { DB: d1(), TELNYX_API_KEY: 'test', TELNYX_CONNECTION_ID: 'conn' } as unknown as Env;
  carrier.verified.clear();
  carrier.codes.clear();
  carrier.requests.length = 0;
});

async function refusal(p: Promise<unknown>, status: number, message: RegExp) {
  await assert.rejects(p, (err: unknown) => err instanceof NumberError && err.status === status && message.test(err.message));
}

async function verify(account: Account, number = mine) {
  await numbers(env).startVerification(account, { number, method: 'sms' });
  return numbers(env).confirmVerification(account, number, '123456');
}

test('a number verified on one account cannot be verified on another', async () => {
  await verify(alice);
  await refusal(numbers(env).startVerification(bob, { number: mine, method: 'sms' }), 409, /another call4me account/);
  await refusal(numbers(env).startVerification(alice, { number: mine, method: 'sms' }), 409, /already verified on this account/);
});
