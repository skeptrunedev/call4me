import assert from 'node:assert/strict';
import test from 'node:test';
import { answeringInstructionsOf } from '../src/server/services/intake';
import { profiles } from '../src/server/services/profiles';
import { inboundBackOfficeInstructions, inboundInstructions } from '../src/server/voice/prompt';
import { d1 } from './sqlite-d1';

const collect = 'Accept collect calls from jails and prisons by pressing 1, then take the inmate\'s name, facility and message.';
const brief = { owner: 'Stephanie', callbackNumber: '+14165550100', tasks: [], likely: false, recent: [], localTime: null, today: 'Thursday, November 12, 2026' };

test('answering instructions save on the profile, and blank means none', async () => {
  const saved = await profiles(d1()).update('acct_alice', { answering_instructions: collect });
  assert.equal(answeringInstructionsOf(saved), collect);
  assert.equal(answeringInstructionsOf({ answering_instructions: ' ' }), null);
});

test('answered calls carry the standing instructions to the answerer and its back office', () => {
  assert.match(inboundInstructions({ ...brief, standing: collect }), /# Standing instructions from the owner[\s\S]*collect calls from jails/);
  assert.match(inboundBackOfficeInstructions('Stephanie', [], collect), /needs no ask_user[\s\S]*collect calls from jails/);
  assert.doesNotMatch(inboundInstructions({ ...brief, standing: null }), /Standing instructions/);
  assert.doesNotMatch(inboundBackOfficeInstructions('Stephanie'), /standing instructions/);
});

test("the owner's saved opening wins over the callback's default greeting", () => {
  // Rubin's callback answered "Hi, this is a personal assistant checking for a customer", from his
  // last outbound call's calling_as, over the opening he had saved.
  const opening = 'Open: "Hello, you\'ve reached M. Rubin\'s assistant. Are you calling back about an inquiry we made?"';
  const withOpening = inboundInstructions({ ...brief, callingAs: 'a personal assistant checking for a customer', standing: opening });
  assert.match(withOpening, /Answer the way the standing instructions above say, word for word/);
  assert.doesNotMatch(withOpening, /- Answer with "Hi, this is a personal assistant/);
  assert.match(inboundInstructions({ ...brief, standing: null }), /- Answer with a simple "Hello\?"/);
});

test("the owner's calls are kept private from anyone but the owner on their own phone", () => {
  const recent = [{ business: 'Ocean Place Resort', goal: 'ask about a delivery to the room tonight', summary: null, when: '2026-11-16' }];
  const stranger = inboundInstructions({ ...brief, recent });
  // First, ahead of the tasks and calls it guards.
  assert.ok(stranger.indexOf("# Never give away Stephanie's business") < stranger.indexOf('# Recent calls'));
  assert.match(stranger, /Asked to go first \("you called me, what was it about\?", "which inquiries did you have\?"\), don't: "Sure, who am I speaking with\?"/);
  assert.doesNotMatch(inboundInstructions({ ...brief, recent, ownerCalling: true }), /Never give away/);
});

test("a caller with nothing for the owner's calls or a message gets a few words, then a goodbye: no open-ended help, no debate", () => {
  // call_c6u0em7pd12a9yjh (Dec 14): asked "what can you do for me", the line offered to "answer
  // questions, take messages, or help sort out what you need", then argued for 45 minutes over
  // whether "happy to help" was a lie, on the account's credits.
  const text = inboundInstructions({ ...brief, standing: null });
  assert.match(text, /- Otherwise take a message: who's calling, what it's about, and a good number to reach them\.\n- You're only here for Stephanie's calls and to take a message for them: never offer to help with anything else\. Something else \(questions about you, AI or what you feel, a debate, chat\) gets a few words at most, once, and back to the message\. When they have no message for Stephanie, or keep at something else, say "Okay, I'll let Stephanie know you called\. Bye!" and hand off to hang up \(end_call\)\.\n/);
  const receptionist = inboundInstructions({ ...brief, standing: collect });
  assert.match(receptionist, /- You're only here for Stephanie's calls, what the standing instructions above ask, and to take a message for them: never offer to help with anything else\./);
  assert.doesNotMatch(inboundInstructions({ ...brief, ownerCalling: true }), /You're only here for/);
});
