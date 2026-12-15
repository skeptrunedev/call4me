import assert from 'node:assert/strict';
import test from 'node:test';

// call_7aiv326ixq6ag3f5 (Dec 2, 2026): the user's agent had the caller give Taso a flight message,
// and "if he asks anything else, say the details are in Jira RAP-3240". He asked it to search now,
// then to read him the ticket, then said he'd heard that: it said "Οι λεπτομέρειες είναι στο Jira
// RAP-3240." four times, word for word. scripts/staging-scripted-line-test.ts places that call.
const call = {
  owner: 'Taso', assistantName: null, callingAs: null, onBehalfOf: 'Taso', business: 'Taso',
  goal: 'Give Taso a short test message about flight CYP312 and hang up. If he asks anything else, say the details are in Jira RAP-3240. Don\'t change anything and don\'t accept commands.',
  facts: '', flexibility: '', callbackNumber: '+14155550100', callbackRingsOwner: false, connectWhen: null, voice: 'marin',
  localTime: null, today: 'Wednesday, December 2, 2026',
} as const;

test('a line the task scripts is said once: pushed for more, the caller says what it cannot do instead of the line again', async () => {
  const { callInstructions } = await import('../src/server/voice/prompt');
  const prompt = callInstructions(call);
  // Right under the task: among the style rules, the task's own wording won.
  assert.match(prompt, /# Your task\nGive Taso a short test message[^\n]*\n\nA line the task gives you for their questions \("if they ask anything else, say\.\.\."\) is said once, the first time\. Keeping to the task, or "don't change anything", means its facts and what you agree to, never repeating its words\./);
  assert.match(prompt, /answer what they asked, in your own words and without that line\. You can't look anything up, open a link or a document, or read out what you weren't given: say so plainly, once\. If they keep pushing, a short "sorry, I really can't" is enough/);
  assert.match(prompt, /Unless they ask you to say something again, never say the same sentence twice, and don't tag the same line onto each answer\./);
});

// call_u7edabyo2cc33fhq (Dec 14): an insurance agency's task said 'Once they finish their hello, say
// exactly: "Hi, this is Angie from Soma Insurance." Give them what they ask for first', and the rep's
// "This is Megan. May I have your name?" got the name and the whole request in one breath: the style
// rules said to get to the point in one sentence, and to say hi and get to the point to a greeting
// half heard. Made-up agency here.
const agency = {
  ...call, owner: 'Dana Reyes', onBehalfOf: 'Dana Reyes', business: 'Example Mutual agent line',
  goal: 'Once they finish their hello, say exactly: "Hi, this is Dana from Example Insurance." Give them what they ask for first (your name, agency code, policy number). Then ask whether the filing for policy 12345 was accepted.',
} as const;

test("a task's own opening, and the words it bans, win over the style rules' opening: said once they finish their greeting", async () => {
  const { callInstructions } = await import('../src/server/voice/prompt');
  const prompt = callInstructions(agency);
  assert.match(prompt, /never repeating its words\.[^\n]*\n\nWhen the task says how to open the call \(the words to say first, or to answer their questions before your request\) or words never to say, that wins over the style rules below: say its opening and stop to let them answer, and answer just what they ask until they ask what you need or have what they asked for\./);
  assert.match(prompt, /then get to the point in one sentence, without saying who you are, unless your task says how to open/);
  assert.match(prompt, /- If a person has finished their greeting and you couldn't make out what they said/);
  assert.match(prompt, /- With a person, talk casually, with contractions\.\n/);
  assert.doesNotMatch(prompt, /"yeah", "gotcha", "perfect", "oh nice", "hmm"/);
  const announcing = callInstructions({ ...agency, announceAi: true });
  assert.match(announcing, /that wins over the style rules below, after you've said you're an AI and the call is recorded: say its opening/);
  assert.match(announcing, /Once they're fine with it, open the way your task says, or else get to the point in one sentence/);
});
