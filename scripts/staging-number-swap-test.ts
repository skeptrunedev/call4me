/**
 * Swapping the free number, on staging: does releasing an account's free number through the API
 * give the old number back to the carrier, leave the account a new free number in the same area
 * code on staging's Telnyx app, and refuse a second swap inside FREE_NUMBER_SWAP_DAYS?
 *
 *   npm run staging:number-swap-test [-- --drop]
 *
 * Chandler's free number showed up as "Spam Risk" to the businesses he called (Dec 1), and he had
 * no way to a new one but asking us. This uses its own account, staging-swap@call4.me, so the
 * business and person numbers the other staging tests call stay put. The account keeps its newest
 * free number between runs, so each run buys one number and gives one back. A run that has to buy it
 * a first one (in 601, Chandler's area code) waits for the carrier to finish setting it up, since
 * Telnyx won't take back a number it is still provisioning.
 *
 * --drop gives up on the swap request the moment the old number is back with the carrier, the way
 * an account's browser dropped its swap on Dec 6, 2s in, after the old number had gone and before
 * the new one was bought, leaving it with no free number. The swap must finish anyway
 * (lib/outlive.ts): the new number shows up in the account's list once the carrier has it.
 */
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { FREE_NUMBER_SWAP_DAYS } from '../src/server/lib/number-schema';
import { telnyx } from '../src/server/lib/telnyx';
import type { Account } from '../src/server/services/accounts';
import { numbers } from '../src/server/services/numbers';
import { at, business, call, db, mintKey, sleep, verdict } from './staging-api';

if (!process.env.TELNYX_API_KEY && existsSync('.dev.vars')) loadEnvFile('.dev.vars');
if (!process.env.TELNYX_API_KEY) throw new Error('TELNYX_API_KEY is not set (nor in .dev.vars)');
const EMAIL = 'staging-swap@call4.me';
const NEAR = '+16015550100';

const carrier = telnyx({ TELNYX_API_KEY: process.env.TELNYX_API_KEY } as Env);
// Staging's Telnyx app: the one its business number rings.
const connection = (await carrier.ownedNumber(business.phone_number))?.connectionId;
if (!connection) throw new Error(`staging's business number ${business.phone_number} is on no Telnyx connection`);
const env = { DB: db, TELNYX_API_KEY: process.env.TELNYX_API_KEY, TELNYX_CONNECTION_ID: connection } as Env;

await db.prepare(`INSERT OR IGNORE INTO accounts (id, email, created_at) VALUES ('acct_stage_swap', ?, ?)`).bind(EMAIL, Date.now()).run();
const account = (await db.prepare(`SELECT * FROM accounts WHERE email = ?`).bind(EMAIL).first<Account>())!;
// Each run starts with no swap on record.
await db.prepare(`UPDATE numbers SET swapped_at = NULL WHERE account_id = ?`).bind(account.id).run();
const token = await mintKey(account.id);

const had = await db.prepare(`SELECT 1 FROM numbers WHERE account_id = ? AND included = 1 AND status = 'active'`).bind(account.id).first();
const old = await numbers(env).ensureIncluded(account, NEAR);
console.log(`${EMAIL} holds free number ${old}${had ? '' : ' (just bought)'}`);
const swap = () => call('DELETE', `/numbers/${encodeURIComponent(old)}`, undefined, token);
let released: { e164: string; replaced_by?: { e164: string } | null } | Error;
if (process.argv.includes('--drop')) {
  if (!had) throw new Error('--drop needs a free number the carrier has finished setting up: run once without it first');
  released = await droppedSwap();
} else {
  released = await swap().catch((err: Error) => err);
  for (let i = 0; !had && released instanceof Error && /carrier/.test(released.message) && i < 10; i++) {
    console.log('the carrier is still setting it up; trying again in 30s');
    await sleep(30_000);
    released = await swap().catch((err: Error) => err);
  }
}
if (released instanceof Error) throw released;
const fresh: string | undefined = released.replaced_by?.e164;
console.log(`swapped ${released.e164} for ${fresh ?? '(none yet)'}`);
const oldAtCarrier = await carrier.ownedNumber(old);
const freshAtCarrier = fresh ? await carrier.ownedNumber(fresh) : null;
const listed = (await call('GET', '/numbers', undefined, token)).numbers as { e164: string; included: boolean }[];
const again = await call('DELETE', `/numbers/${encodeURIComponent(fresh ?? old)}`, undefined, token).then(
  () => 'swapped again',
  (err: Error) => err.message,
);
console.log(`second swap: ${again}`);

const passed = verdict([
  ['the old number went back to the carrier', oldAtCarrier === null],
  ['the account got a new free number', Boolean(fresh) && fresh !== old && listed.some((n) => n.e164 === fresh && n.included) && !listed.some((n) => n.e164 === old)],
  [`the new number is in ${NEAR.slice(2, 5)}, on staging's Telnyx app`, Boolean(fresh?.startsWith(NEAR.slice(0, 5))) && freshAtCarrier?.connectionId === connection],
  [`a second swap inside ${FREE_NUMBER_SWAP_DAYS} days is refused`, /swapped again from/.test(again)],
]);
process.exit(passed ? 0 : 1);

/** The swap, given up on as soon as the old number is back with the carrier; then the new free number, once the account lists it. */
async function droppedSwap(): Promise<{ e164: string; replaced_by: { e164: string } | null }> {
  const giveUp = new AbortController();
  const sent = call('DELETE', `/numbers/${encodeURIComponent(old)}`, undefined, token, giveUp.signal).catch(() => null);
  for (let i = 0; i < 100 && (await carrier.ownedNumber(old)); i++) await sleep(100);
  giveUp.abort();
  const answered = await sent;
  console.log(answered ? 'the swap answered before the old number was seen going back: nothing was dropped' : `dropped the swap request at ${at(Date.now())}, with the old number back with the carrier`);
  for (let i = 0; i < 45; i++) {
    const listed = (await call('GET', '/numbers', undefined, token)).numbers as { e164: string; included: boolean }[];
    const fresh = listed.find((n) => n.included && n.e164 !== old);
    if (fresh) return { e164: old, replaced_by: fresh };
    await sleep(1000);
  }
  return { e164: old, replaced_by: null };
}
