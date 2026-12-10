import assert from 'node:assert/strict';
import test from 'node:test';
import { midConversation } from '../src/server/voice/time-limit';

const s = (n: number) => 1_800_000_000_000 + n * 1000;

test('both sides spoke just now: still talking', () => {
  assert.equal(midConversation({ theirsAt: s(880), oursAt: s(885), personOn: false, now: s(896) }), true);
});

test('a rep quietly looking up what we just gave them is still mid-conversation', () => {
  // Raghav's T-Mobile call: the rep read his number back at 835s, he corrected it at 840s, and the
  // hard stop came at 896s while she checked it.
  assert.equal(midConversation({ theirsAt: s(835), oursAt: s(840), personOn: false, now: s(896) }), true);
});

test('they spoke last and went quiet: not waiting on them', () => {
  assert.equal(midConversation({ theirsAt: s(840), oursAt: s(835), personOn: false, now: s(896) }), false);
});

test("a rep's lookup starts when our question ends, not at their last word", () => {
  // Lidl Antwerpen: they asked what to check, our three-part question took 21s, and they went to look.
  assert.equal(midConversation({ theirsAt: s(700), oursAt: s(721), personOn: false, now: s(839) }), true);
  // Our caller talking into the quiet much later ("are you still there?") doesn't restart their lookup.
  assert.equal(midConversation({ theirsAt: s(700), oursAt: s(800), personOn: false, now: s(839) }), false);
});

test('a long silence after our answer ends it', () => {
  assert.equal(midConversation({ theirsAt: s(700), oursAt: s(705), personOn: false, now: s(896) }), false);
});

test('with the user on the call it counts, even after a long silence', () => {
  assert.equal(midConversation({ theirsAt: s(890), oursAt: 0, personOn: true, now: s(896) }), true);
  assert.equal(midConversation({ theirsAt: s(700), oursAt: s(705), personOn: true, now: s(896) }), true);
});

test('a rep waiting on our answer while we wait on the user is mid-conversation', async () => {
  const { midConversation } = await import('../src/server/voice/time-limit');
  const now = 1_000_000;
  // Jeremy's SONIFI call: we said "still waiting on Jeremy" 30s before the stop, the rep asked a question 22s before it.
  assert.ok(midConversation({ theirsAt: now - 22_000, oursAt: now - 30_000, personOn: false, now }));
  // Nobody has said anything in a while: over.
  assert.ok(!midConversation({ theirsAt: now - 40_000, oursAt: now - 150_000, personOn: false, now }));
  // A recording long after we last spoke: over.
  assert.ok(!midConversation({ theirsAt: now - 5_000, oursAt: now - 200_000, personOn: false, now }));
});

test('someone who just came on from a hold and greeted us is waiting on our answer, though our caller has not spoken', () => {
  // Micro Center (call_0acpmpqa7pt52oon): "my name is" ended the hold 130ms before the hard stop of a
  // call our caller had been silent through, menu and queue.
  assert.equal(midConversation({ theirsAt: s(69.87), oursAt: 0, personOn: false, now: s(70), greetedAt: s(69.87) }), true);
  // Answered since, it's the ordinary conversation rule.
  assert.equal(midConversation({ theirsAt: s(75), oursAt: s(72), personOn: false, now: s(80), greetedAt: s(69.87) }), true);
  // A greeting long gone, nothing said since: over.
  assert.equal(midConversation({ theirsAt: s(30), oursAt: 0, personOn: false, now: s(70), greetedAt: s(30) }), false);
  // A recording talking at the stop, with nobody having greeted us: over, as before.
  assert.equal(midConversation({ theirsAt: s(69.87), oursAt: 0, personOn: false, now: s(70) }), false);
});
