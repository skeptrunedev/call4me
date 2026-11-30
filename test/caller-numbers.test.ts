import assert from 'node:assert/strict';
import test from 'node:test';
import { redact } from '../src/server/services/call-store';
import { callInstructions, readableNumbers } from '../src/server/voice/prompt';

// call_g6i3d5xx6h2vss6m: the brief's "Reservation 774722" was said "seven seven four seven two" every
// time. On staging, spaced digits were read right where one run of digits, or words, were not.
const call = {
  owner: 'Zack Lee', assistantName: null, callingAs: null, onBehalfOf: 'Zack Lee', business: 'Amtrak',
  goal: 'Get a refund for reservation 774722.', facts: 'Reservation 774722, case 08141703.\nTrain 774 on Nov 19, 2026, $58.00.', flexibility: 'A travel credit instead is fine if under $1,250.',
  callbackNumber: '+14155550100', callbackRingsOwner: false, connectWhen: null, voice: 'marin', localTime: null, today: 'Monday, November 30, 2026',
} as const;

test("the caller's task has its long numbers spaced out digit by digit", () => {
  const prompt = callInstructions(call);
  assert.match(prompt, /# Your task\nGet a refund for reservation 7 7 4 7 2 2\./);
  assert.match(prompt, /Reservation 7 7 4 7 2 2, case 0 8 1 4 1 7 0 3\.\nTrain 774 on Nov 19, 2026, \$58\.00\./);
  assert.doesNotMatch(prompt, /774722|08141703/);
});

test('short numbers, amounts, emails and codes stay as written', () => {
  for (const text of ['Train 774 at 10:30 on 11/19/2026', '$12345 deposit', '12345.67 owed', 'email zack12345@gmail.com', 'code A1234567', 'call (415) 555-0123']) assert.equal(readableNumbers(text), text);
  assert.equal(readableNumbers('zip 94110, ticket #20262704000032'), 'zip 9 4 1 1 0, ticket #2 0 2 6 2 7 0 4 0 0 0 0 3 2');
});

test('a numeric secret is masked however the transcript writes it', () => {
  const secrets = ['4242424242424242', '0815'];
  assert.equal(redact('card 4242424242424242 ok', secrets), 'card •••• ok');
  assert.equal(redact('card 4 2 4 2 4 2 4 2 4 2 4 2 4 2 4 2.', secrets), 'card ••••.');
  assert.equal(redact('the PIN is zero eight one five, thanks', secrets), 'the PIN is ••••, thanks');
  assert.equal(redact('PIN oh-eight-one-five', secrets), 'PIN ••••');
  // Other numbers, and a secret that isn't a number, are matched as before.
  assert.equal(redact('room 0816, gate code alpha7', ['0815', 'alpha7']), 'room 0816, gate code ••••');
});
