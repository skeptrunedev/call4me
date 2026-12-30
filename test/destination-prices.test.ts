import assert from 'node:assert/strict';
import test from 'node:test';
import { destinationPrice } from '../src/server/lib/rates';

const STANDARD_CENTS = 25;
const US = { e164: '+12125550123', country: 'US' };
const UK = { e164: '+442071234567', country: 'GB' };
/** Cents a minute for a call to UK number `to` from caller ID `from` (null: the free US number). */
const price = (to: string, from: typeof US | null) => destinationPrice({ e164: to, country: 'GB' }, from) ?? STANDARD_CENTS;

// Dec 30, 2026: UK 0800 and 03 calls were billed $1.50/min from a UK caller ID and $0.80 from a US
// one, at the dearest UK row of any kind (NGCS service charges for 084/087/09 numbers, which are
// never dialed), where the carrier charges $0.00 to $0.02.
test('UK freephone and 03 numbers cost the standard price from a US or UK caller ID', () => {
  for (const to of ['+448001234567', '+448081234567', '+443001234567', '+443301234567']) {
    for (const from of [null, US, UK]) assert.equal(price(to, from), STANDARD_CENTS, `${to} from ${from?.country ?? 'the free number'}`);
  }
});

test('UK mobiles and VoIP numbers still cost more than the standard price', () => {
  assert.equal(price('+447911123456', null), 40);
  assert.equal(price('+445612345678', null), 80);
  assert.equal(price('+445612345678', UK), 55);
});
