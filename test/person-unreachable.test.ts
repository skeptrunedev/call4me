import assert from 'node:assert/strict';
import test from 'node:test';
import { unreachableNote } from '../src/server/voice/person';

test('a ring to join that the phone declines says so, and how to let the number through', () => {
  for (const sip of ['603', '607', '608']) {
    assert.equal(
      unreachableNote('Anna', '+12627930354', sip),
      "Anna's phone declined the call from +12627930354: it may be on Do Not Disturb or blocking unknown callers, and saving +12627930354 as a contact lets it ring through",
    );
  }
  assert.equal(unreachableNote('Anna', undefined, '603'), "Anna's phone declined the call");
});

/**
 * jbb@scryent.com, Dec 11: three rings to join from his new call4me number each ended within a
 * second with SIP 603, and each note said his phone declined it. Telnyx's hangup said otherwise:
 * hangup_cause network_blocked, reason "SIP;cause=436;text=\"Bad identity Info\"". His carrier
 * refused the call on its caller ID check before it rang, so his phone had no record of it, and the
 * advice to save the number as a contact could not have helped.
 */
test('a ring the phone network blocks says it never reached their phone, not that they declined', () => {
  const note = unreachableNote('Jordan', '+16196375147', '603', 'network_blocked');
  assert.equal(note, "Jordan's phone network blocked the call from +16196375147 before it rang, so it never reached Jordan's phone: Jordan didn't decline it, and saving the number as a contact won't get it through");
  assert.doesNotMatch(note, /declined the call|Do Not Disturb/);
  assert.equal(unreachableNote('Jordan', undefined, '603', 'network_blocked'), "Jordan's phone network blocked the call before it rang, so it never reached Jordan's phone: Jordan didn't decline it, and saving the number as a contact won't get it through");
  // A 603 the phone itself sends (Telnyx's user_busy, or no cause) is still the phone declining.
  for (const cause of ['user_busy', 'call_rejected', null, undefined]) assert.match(unreachableNote('Jordan', '+16196375147', '603', cause), /^Jordan's phone declined the call from/);
});

test('a busy line and a ring nobody answered keep their own notes', () => {
  assert.equal(unreachableNote('Anna', '+12627930354', '486'), "Anna's line was busy");
  for (const sip of ['487', '480', null, undefined]) assert.equal(unreachableNote('Anna', '+12627930354', sip), "Anna didn't join (no answer or voicemail)");
});
