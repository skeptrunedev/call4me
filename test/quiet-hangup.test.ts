import assert from 'node:assert/strict';
import test from 'node:test';
import { callInstructions, inboundInstructions } from '../src/server/voice/prompt';

// Nov 29, 2026: eleven placed calls in a week ended "Bye. 'Kay, hanging up." The voice model narrated
// its hang-up hand-off after the goodbye, as it once narrated key presses ("pressing one").
const placed = {
  owner: 'Alex Kim', assistantName: null, callingAs: null, onBehalfOf: 'Alex Kim', business: 'Example Kitchen', goal: 'Ask their hours today.',
  facts: '', flexibility: '', callbackNumber: '+14155550100', callbackRingsOwner: false, connectWhen: null, voice: 'marin', localTime: null, today: 'Sunday, November 29, 2026',
} as const;
const answered = { owner: 'Alex Kim', assistantName: null, callingAs: null, callbackNumber: '+14155550100', tasks: [], likely: false, recent: [], localTime: null, today: 'Sunday, November 29, 2026', standing: null };

test('placed and answered calls hand off the hang-up without announcing it', () => {
  const rule = /The call is over: [^\n]*Hand it off without a word: your goodbye is the last thing they hear, so no "okay", no "hanging up", no "ending the call"\./;
  assert.match(callInstructions(placed), rule);
  assert.match(inboundInstructions(answered), rule);
});
