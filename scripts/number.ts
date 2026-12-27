/**
 * Buy a phone number on someone's account, the way call4me_buy_number does for them: same carrier
 * order, same charge from their balance, pending while the carrier reviews it.
 *
 *   npm run number -- buy <email> <country> [--gift] [--local|--staging]
 *   npm run number -- adopt <email> <number> [--local|--staging]
 *   npm run number -- swap <email> [--local|--staging]
 *   npm run number -- assign <email> <area code> [--local|--staging]
 *   npm run number -- release <number>... [--dry-run] [--local|--staging]
 *   npm run number -- share|unshare <number> [--local|--staging]
 *   npm run number -- move <number> <email> [--local|--staging]
 *   npm run number -- cancel <number> [--local|--staging]
 *   npm run number -- cnam <name> [--dry-run]
 *   npm run number -- texts <number> receive|send|off [--yes] [--sender-approved] [--local|--staging]
 *
 * texts checks a paid US number and its existing Telnyx messaging settings. No provider writes.
 * Only --yes changes call4me. send also requires --sender-approved to confirm this sender's
 * approval for customer texts. receive disables sending but keeps history. off deletes it.
 *
 * cancel gives up on a number still pending the carrier's review and gives back what buying it
 * took, as services/numbers.ts does when the carrier turns an order down (same refund entry, so it
 * is never given twice). For an order the carrier leaves pending instead: a declined document puts
 * the number in requirement-info-exception, the order itself still reads pending, and settle()
 * would wait on it forever (a Lithuania order, Nov 28 to Dec 22). The carrier's order is left
 * alone; if it completes after all, release gives that number back.
 *
 * adopt makes a US number already on our carrier account and connection the account's free first
 * number: one whose order the carrier finished after the first call that placed it stopped
 * waiting, before services/numbers.ts ensureIncluded recorded orders first. A US number the account
 * bought itself becomes its free one too and stops renewing, for an account that lost its free
 * number to us.
 *
 * assign gives an account its free number now, in the area code asked for when one is for sale,
 * the way its first call would (services/numbers.ts ensureIncluded): for a team account whose
 * people should save its number as a contact before the first call rings them. It does nothing
 * for an account that already has one.
 *
 * swap trades the account's free number for a new free one in the same area code, as "get a new
 * number" does on the account page, but without waiting out the days since their last swap: for a
 * customer whose new number businesses' phones label as spam again, who asked us for another.
 *
 * release gives numbers no account holds back to the carrier, so they stop billing: ones such an
 * order left behind. It refuses any number an account holds (pending or active), and any the
 * carrier doesn't have on this environment's connection. --dry-run only says which it would give back.
 *
 * --gift credits the price back, so the number costs them nothing today (its monthly renewal still
 * comes from their balance, as for any bought number). buy needs TELNYX_API_KEY and
 * TELNYX_CONNECTION_ID in the environment.
 *
 * --staging works on staging's database (wrangler.staging.jsonc); give it staging's Telnyx app as
 * TELNYX_CONNECTION_ID so the number rings the staging workers, not production.
 *
 * move hands a number the account bought to another account, as merge-accounts does for every
 * number: it rings, calls and renews (from the new balance) for that account from now on. A free
 * number stays with its account; give the other one its own with assign.
 *
 * share lets every account call that number's country from it (services/numbers.ts sharedNumber);
 * it stays on its account, which keeps paying for it. unshare makes it that account's own again.
 *
 * cnam sets the CNAM caller name (letters, numbers and spaces, up to 15 characters) on every active
 * +1 number on the account through one Telnyx bulk job. Telnyx lists it for free; landlines that
 * look up CNAM show the name instead of just the number.
 */
import { now } from '../src/server/lib/ids';
import { checkDialable, formatPhone } from '../src/server/lib/phone';
import { accounts } from '../src/server/services/accounts';
import { numbers } from '../src/server/services/numbers';
import { telnyx } from '../src/server/lib/telnyx';
import { cliD1 } from './d1-cli';
import { configureTexts, textsUsage } from './number-texts';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
// buy takes an email, share and unshare a phone number.
const positional = args.filter((a) => !a.startsWith('--'));
const [command, target, country] = positional;
const db = cliD1(flags.has('--local') ? '--local' : '--remote', flags.has('--staging') ? 'staging' : 'production');

if (command === 'texts') {
  try {
    console.log(await configureTexts(db, positional.slice(1), flags, process.env.TELNYX_API_KEY));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  process.exit(0);
}

if (command === 'share' || command === 'unshare') {
  const parsed = checkDialable(target ?? '');
  if (!parsed.ok) {
    console.error('usage: npm run number -- share|unshare <number> [--local|--staging]');
    process.exit(1);
  }
  const row = await db.prepare(`SELECT n.id, n.country, a.email FROM numbers n JOIN accounts a ON a.id = n.account_id WHERE n.phone_number = ? AND n.status = 'active'`).bind(parsed.e164).first<{ id: string; country: string; email: string }>();
  if (!row) {
    console.error(`${parsed.e164} is not an active number`);
    process.exit(1);
  }
  await db.prepare(`UPDATE numbers SET shared = ? WHERE id = ?`).bind(command === 'share' ? 1 : 0, row.id).run();
  console.log(command === 'share' ? `${formatPhone(parsed.e164)} is shared: every account can call ${row.country} from it (paid by ${row.email})` : `${formatPhone(parsed.e164)} is ${row.email}'s own again`);
  process.exit(0);
}

if (command === 'move') {
  const parsed = checkDialable(target ?? '');
  const to = country?.trim().toLowerCase();
  if (!parsed.ok || !to?.includes('@')) {
    console.error('usage: npm run number -- move <number> <email> [--local|--staging]');
    process.exit(1);
  }
  const row = await db.prepare(`SELECT n.id, n.included, a.email FROM numbers n JOIN accounts a ON a.id = n.account_id WHERE n.phone_number = ? AND n.status = 'active'`).bind(parsed.e164).first<{ id: string; included: number; email: string }>();
  const dest = await accounts(db).byEmail(to);
  const reason = !row ? 'it is not an active number' : row.included ? `it is ${row.email}'s free number` : !dest ? `no account for ${to}` : row.email === to ? `${to} already has it` : null;
  if (reason) {
    console.error(`kept ${formatPhone(parsed.e164)}: ${reason}`);
    process.exit(1);
  }
  await db.prepare(`UPDATE numbers SET account_id = ? WHERE id = ?`).bind(dest!.id, row!.id).run();
  console.log(`${formatPhone(parsed.e164)} moved from ${row!.email} to ${to}`);
  process.exit(0);
}

if (command === 'cancel') {
  const parsed = checkDialable(target ?? '');
  if (!parsed.ok) {
    console.error('usage: npm run number -- cancel <number> [--local|--staging]');
    process.exit(1);
  }
  const row = await db.prepare(`SELECT n.id, n.account_id, a.email FROM numbers n JOIN accounts a ON a.id = n.account_id WHERE n.phone_number = ? AND n.status = 'pending'`).bind(parsed.e164).first<{ id: string; account_id: string; email: string }>();
  if (!row) {
    console.error(`kept ${formatPhone(parsed.e164)}: it is not a pending number`);
    process.exit(1);
  }
  const paid = await db.prepare(`SELECT -amount_cents AS cents FROM ledger WHERE ref = ?`).bind(`number:${row.id}:buy`).first<{ cents: number }>();
  const r = await db.prepare(`UPDATE numbers SET status = 'failed', released_at = ? WHERE id = ? AND status = 'pending'`).bind(now(), row.id).run();
  if ((r.meta.changes ?? 0) === 0) {
    console.error(`kept ${formatPhone(parsed.e164)}: it stopped being pending just now`);
    process.exit(1);
  }
  const cents = paid?.cents ?? 0;
  const refunded = cents > 0 && (await accounts(db).post(row.account_id, cents, 'refund', `number:${row.id}:refund`, `order failed for ${formatPhone(parsed.e164)}`));
  console.log(`cancelled ${formatPhone(parsed.e164)} for ${row.email}; ${refunded ? `$${(cents / 100).toFixed(2)} back on their balance` : 'nothing to give back'}`);
  process.exit(0);
}

if (command === 'cnam') {
  const name = (target ?? '').trim();
  if (!name || name.length > 15 || !/^[A-Za-z0-9 ]+$/.test(name)) {
    console.error('usage: npm run number -- cnam <name> [--dry-run] (letters, numbers and spaces, up to 15 characters)');
    process.exit(1);
  }
  if (!process.env.TELNYX_API_KEY) {
    console.error('TELNYX_API_KEY must be set');
    process.exit(1);
  }
  const carrier = telnyx({ TELNYX_API_KEY: process.env.TELNYX_API_KEY } as unknown as Env);
  const numbers = (await carrier.activeNumbers()).filter((n) => n.phoneNumber.startsWith('+1'));
  if (flags.has('--dry-run')) {
    console.log(`would set CNAM "${name}" on ${numbers.length} active +1 numbers`);
    process.exit(0);
  }
  const job = await carrier.setCnam(numbers.map((n) => n.phoneNumber), name);
  console.log(`set CNAM "${name}" on ${numbers.length} active +1 numbers: job ${job.id} (${job.status})`);
  process.exit(0);
}

const usage = 'usage: npm run number -- buy <email> <country> [--gift] [--local|--staging]\n       npm run number -- adopt <email> <number> [--local|--staging]\n       npm run number -- swap <email> [--local|--staging]\n       npm run number -- assign <email> <area code> [--local|--staging]\n       npm run number -- release <number>... [--dry-run] [--local|--staging]\n       npm run number -- share|unshare <number> [--local|--staging]\n       npm run number -- move <number> <email> [--local|--staging]\n       npm run number -- cancel <number> [--local|--staging]\n       npm run number -- cnam <name> [--dry-run]\n       ' + textsUsage;

if (command === 'release') {
  const listed = positional.slice(1);
  if (!listed.length || !process.env.TELNYX_API_KEY || !process.env.TELNYX_CONNECTION_ID) {
    console.error(listed.length ? 'TELNYX_API_KEY and TELNYX_CONNECTION_ID must be set' : usage);
    process.exit(1);
  }
  const carrier = telnyx({ TELNYX_API_KEY: process.env.TELNYX_API_KEY } as unknown as Env);
  let refused = 0;
  for (const number of listed) {
    const parsed = checkDialable(number);
    const e164 = parsed.ok ? parsed.e164 : number;
    const held = await db.prepare(`SELECT a.email, n.status FROM numbers n JOIN accounts a ON a.id = n.account_id WHERE n.phone_number = ? AND n.status IN ('pending', 'active')`).bind(e164).first<{ email: string; status: string }>();
    const owned = held ? null : await carrier.ownedNumber(e164);
    const reason = held ? `${held.email} holds it (${held.status})` : !owned ? 'the carrier has no such number on our account' : owned.connectionId !== process.env.TELNYX_CONNECTION_ID ? `it rings connection ${owned.connectionId}, not this environment's` : null;
    if (reason) {
      console.error(`kept ${formatPhone(e164)}: ${reason}`);
      refused++;
      continue;
    }
    if (flags.has('--dry-run')) {
      console.log(`would release ${formatPhone(e164)}: on our carrier account, held by no account`);
      continue;
    }
    await carrier.releaseNumber(e164);
    console.log(`released ${formatPhone(e164)}`);
  }
  process.exit(refused ? 1 : 0);
}

const email = target;
const adopting = command === 'adopt';
const swapping = command === 'swap';
const assigning = command === 'assign';
const validTarget = swapping || (adopting ? !!country : assigning ? /^[2-9]\d{2}$/.test(country ?? '') : /^[A-Za-z]{2}$/.test(country ?? ''));
if (!(command === 'buy' || adopting || swapping || assigning) || !email?.includes('@') || !validTarget) {
  console.error(usage);
  process.exit(1);
}
if (!process.env.TELNYX_API_KEY || !process.env.TELNYX_CONNECTION_ID) {
  console.error('TELNYX_API_KEY and TELNYX_CONNECTION_ID must be set');
  process.exit(1);
}

const env = { DB: db, TELNYX_API_KEY: process.env.TELNYX_API_KEY, TELNYX_CONNECTION_ID: process.env.TELNYX_CONNECTION_ID } as unknown as Env;
const ledger = accounts(db);
const account = await ledger.byEmail(email.trim().toLowerCase());
if (!account) {
  console.error(`no account for ${email}`);
  process.exit(1);
}

if (swapping) {
  const swapped = await numbers(env).swapIncluded(account, { anyTime: true });
  console.log(`swapped ${email}'s free number ${swapped.number} for ${swapped.replaced_by?.number ?? 'none yet: the carrier is still setting it up, or none is for sale and their next call gets one'}`);
  process.exit(0);
}

if (assigning) {
  // ensureIncluded takes the area code from a US number near where the account calls.
  const number = await numbers(env).ensureIncluded(account, `+1${country}5550100`);
  console.log(`${formatPhone(number)} is ${email}'s free call4me number`);
  process.exit(0);
}

if (adopting) {
  const view = await numbers(env).adoptIncluded(account, country!);
  console.log(`${view.number} is now ${email}'s free call4me number`);
  process.exit(0);
}

const bought = await numbers(env).buy(account, { country });
const view = bought.number ?? bought.pending!;
const row = await db.prepare(`SELECT id FROM numbers WHERE account_id = ? AND phone_number = ? ORDER BY created_at DESC LIMIT 1`).bind(account.id, view.e164).first<{ id: string }>();
const paid = row ? await db.prepare(`SELECT -amount_cents AS cents FROM ledger WHERE ref = ?`).bind(`number:${row.id}:buy`).first<{ cents: number }>() : null;
if (flags.has('--gift') && row && paid?.cents) {
  await ledger.post(account.id, paid.cents, 'adjustment', `number:${row.id}:gift`, `${view.country_name} number ${view.number}, on us`);
}
const balance = await ledger.balanceCents(account.id);
console.log(
  `${bought.pending ? 'ordered, waiting on the carrier' : 'bought'}: ${view.number} (${view.country_name} ${view.type}, ${view.monthly}/month) for ${email}` +
    `${flags.has('--gift') ? `, gifted $${((paid?.cents ?? 0) / 100).toFixed(2)}` : ''}. balance: $${(balance / 100).toFixed(2)}`,
);
