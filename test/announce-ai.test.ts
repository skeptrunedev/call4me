import assert from 'node:assert/strict';
import test from 'node:test';
import { placeCallInput } from '../src/server/lib/call-schema';

// Nov 29, 2026: a customer about to cold-call ten Pennsylvania businesses, where recording a call needs
// everyone's consent, asked for the caller to say up front that it's an AI and that the call is recorded.
// By default it says neither unless asked; announce_ai makes it open with both, and only to a person.
const placed = {
  owner: 'Reid Dorsey', assistantName: null, callingAs: null, onBehalfOf: 'Reid Dorsey', business: 'Example Bakery',
  goal: 'Offer a free small AI project and ask about a short intro meeting.', facts: '', flexibility: '', callbackNumber: '+14155550100',
  callbackRingsOwner: false, connectWhen: null, voice: 'marin', localTime: null, today: 'Sunday, November 29, 2026',
} as const;

test('by default the caller brings up neither AI nor recording', async () => {
  const { callInstructions } = await import('../src/server/voice/prompt');
  const text = callInstructions(placed);
  assert.match(text, /- Never mention AI, bots, or anything automated unless they ask you directly/);
  assert.match(text, /then get to the point in one sentence, without saying who you are/);
  assert.doesNotMatch(text, /this call is recorded\. Is that alright\?/);
  assert.equal(callInstructions({ ...placed, announceAi: false }), text);
});

test('announce_ai opens with the AI and recording notice to each person, and hangs up if they decline', async () => {
  const { callInstructions } = await import('../src/server/voice/prompt');
  const text = callInstructions({ ...placed, announceAi: true });
  assert.match(text, /"Hi, I'm Reid Dorsey's AI assistant, and this call is recorded\. Is that alright\?"/);
  assert.match(text, /again to anyone you're transferred to, never to a phone menu, a recording or a voicemail greeting/);
  assert.match(text, /If they'd rather not talk to an AI or be recorded, thank them and hand off to hang up \(end_call\)/);
  assert.match(text, /Say hi, say you're an AI and the call is recorded, and get to the point anyway/);
  assert.match(text, /# If they ask whether you're a person\nYou told them up front that you're an AI\./);
  assert.match(text, /# If they ask whether the call is recorded\nYou told them up front: the call is recorded for Reid Dorsey\./);
  assert.match(text, /Say that you're Reid Dorsey's AI assistant, what it's about, and the callback number/);
  for (const silent of [/Never mention AI, bots/, /without saying who you are/, /Don't bring it up yourself/]) assert.doesNotMatch(text, silent);
});

test('calling as a company, the notice names the company and the caller name', async () => {
  const { callInstructions } = await import('../src/server/voice/prompt');
  const text = callInstructions({ ...placed, callingAs: 'Padlock Cyber', assistantName: 'Jordan', announceAi: true });
  assert.match(text, /"Hi, I'm Jordan, an AI assistant from Padlock Cyber, and this call is recorded\. Is that alright\?"/);
});

test('agents can ask for it on a call, and it is off unless they do', () => {
  const input = placeCallInput('agents');
  assert.equal(input.parse({ to: '+14155550123', business: 'Example Bakery', goal: 'Say hi.', category: 'general', announce_ai: true }).announce_ai, true);
  assert.equal(input.parse({ to: '+14155550123', business: 'Example Bakery', goal: 'Say hi.', category: 'general' }).announce_ai, undefined);
});
