import assert from 'node:assert/strict';
import test from 'node:test';
import { kind, TALLY_MS, Tally } from '../src/server/voice/tally';

test('a stretch of a call is logged once, busiest first, with sizes, and the next starts empty', () => {
  const tally = new Tally();
  let now = 1_000;
  for (let i = 0; i < 500; i++, now += 20) assert.equal(tally.add('phone media', now, 172), null);
  assert.equal(tally.add('alarm', now - 20), null);
  tally.late(3);
  tally.late(41);
  tally.late(7);
  const line = tally.add('live session.output_audio.delta', 1_000 + TALLY_MS, 4_000);
  assert.equal(line, 'tally over 10.0s, timers up to 41ms late: phone media 500 (84.0KB), alarm 1, live session.output_audio.delta 1 (3.9KB)');
  // The next stretch counts from where that one ended, and has nothing of it.
  assert.equal(tally.add('phone media', 1_000 + TALLY_MS + 20, 172), null);
  assert.equal(tally.add('alarm', 1_000 + 2 * TALLY_MS), 'tally over 10.0s, timers up to 0ms late: phone media 1 (172B), alarm 1');
});

test('a type name from outside that is not a plain name is never logged as sent', () => {
  assert.equal(kind('live', 'session.output_audio.delta'), 'live session.output_audio.delta');
  assert.equal(kind('phone', 'media'), 'phone media');
  for (const odd of ['4111 1111 1111 1111', 'call me at 415', 'media"}', '', 'x'.repeat(65), undefined, 7]) assert.equal(kind('live', odd), 'live other');
});
