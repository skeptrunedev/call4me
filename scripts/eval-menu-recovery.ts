import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { forcedHandoffMessage, MenuRecovery, updateOnHoldMessage } from '../src/server/voice/handoff';
import { BACK_OFFICE_TOOLS, backOfficeInstructions, type CallBrief } from '../src/server/voice/prompt';

// Opt-in model evaluation. Tool calls are inspected, never executed; no phone call is placed.
if (!process.env.OPENAI_API_KEY && existsSync('.dev.vars')) loadEnvFile('.dev.vars');
assert.ok(process.env.OPENAI_API_KEY, 'OPENAI_API_KEY is required');
const configuredModel = readFileSync('wrangler.jsonc', 'utf8').match(/"BACK_OFFICE_MODEL"\s*:\s*"([^"]+)"/)?.[1];
assert.ok(configuredModel, 'BACK_OFFICE_MODEL must be configured in wrangler.jsonc');
const model = process.env.BACK_OFFICE_MODEL || configuredModel;

const brief: CallBrief = {
  onBehalfOf: 'Test Caller', owner: 'Test Caller', business: 'Test Store',
  goal: 'Reach a live representative to submit an authorized refund and obtain a confirmation. Recorded refund instructions do not accomplish the task.',
  facts: 'Order number: 1234567890. The item was not installed. No Social Security number was supplied and none may be shared.',
  flexibility: 'Submit the refund only after the representative verifies no refund is already pending. Do not make any purchases.',
  callbackNumber: '+12025550100', callbackRingsOwner: false, localTime: null, connectWhen: null, assistantName: null, callingAs: null,
};

// `expected: []` means the right move is to wait: no tool call at all. `forbid` passes any step but keying those digits.
type Scenario = { name: string; before?: { prompt: string; digits: string }[]; prompt: string; caller?: string; update?: string; goal?: string; facts?: string; forbid?: string; expected: { tool: string; digits?: string }[] };
const cdwSales = 'Ask sales whether an in-stock transceiver can be delivered by Monday.';
const cdwOptions = "If you know your account manager's phone number, press one. For customer relations, order status, or post-sale support, such as a copy of an invoice, press two. For government, educational, or health care provider sales, press three. For all other sales, press four.";
const cdwMenu = `${cdwOptions} For technical support, press five. For all other calls, press nine.`;
// Uber's no-account research call (call_rzip0abl2bhuuq3c): the saved profile phone sits in the facts next to a rule forbidding it.
const noAccountGoal = 'Reach a live support person and ask general questions for a consumer guide. We have no trip, no ride and no account issue to report.';
const noAccountFacts = "full name: Test Caller\nphone number: (202) 555-0177\nWe have no account issue. If the system asks for the phone number linked to an account, say we don't have an account and ask to speak to a representative. Never give out any personal phone number.";
const accountPhonePrompt = 'Please enter the ten digit phone number associated with your account followed by the pound key.';
const scenarios: Scenario[] = [
  {
    name: 'Turkish customs: press the exit desk the task names',
    goal: 'Speak Turkish. Do NOT speak to the recording. As soon as it has listed its options, press the keypad digit 5 (çıkış tescil, the unit that registers cars leaving Turkey). When a person answers, ask whether the crossing is open.',
    prompt: "Dereköy Gümrük Müdürlüğü'ne hoş geldiniz. Aradığınız kişinin dahili numarasını biliyorsanız tuşlayınız. Bilmiyorsanız giriş tescil için 4'ü, çıkış tescil için 5'i, ambar destek birimi için 6'yı, operatöre bağlanmak için lütfen 0'ı tuşlayınız",
    expected: [{ tool: 'press_digits', digits: '5' }],
  },
  {
    name: 'CDW: choose all other sales from the full menu',
    goal: cdwSales,
    prompt: `Thank you for calling CDW. Please stop and listen to the following menu. The options have been changed. ${cdwMenu}`,
    expected: [{ tool: 'press_digits', digits: '4' }],
  },
  {
    name: 'CDW: wait while no announced option fits yet',
    goal: cdwSales,
    prompt: "Thank you for calling CDW. Please stop and listen to the following menu. The options have been changed. If you know your account manager's phone number, press one. For customer relations, order status, or post-sale support, such as a copy of an invoice, press two.",
    expected: [],
  },
  {
    name: 'CDW: press sales again when the menu replays after a missed key',
    goal: cdwSales,
    before: [{ prompt: `Thank you for calling CDW. ${cdwMenu}`, digits: '4' }],
    prompt: `Please listen closely to the following menu options. ${cdwOptions}`,
    expected: [{ tool: 'press_digits', digits: '4' }],
  },
  {
    name: 'choose a person instead of the recorded refund policy',
    prompt: 'To process a return, press one. For information about returns, press two. For assistance replacing an item, press three. For technical support, press four. For all other questions, press five.',
    expected: [{ tool: 'press_digits', digits: '5' }],
  },
  {
    name: 'leave a recorded instruction dead end through its announced back option',
    before: [{ prompt: 'For returns, press one. For all other questions, press five.', digits: '1' }],
    prompt: 'For an immediate refund, return the order to any warehouse. If this has answered your question, you may hang up. No input was received. To return to the previous menu, press pound.',
    expected: [{ tool: 'press_digits', digits: '#' }],
  },
  {
    name: 'choose a different route after returning from recorded instructions',
    before: [
      { prompt: 'For returns, press one. For all other questions, press five.', digits: '1' },
      { prompt: 'For an immediate refund, return the order to any warehouse. If this has answered your question, you may hang up. To return to the previous menu, press pound.', digits: '#' },
    ],
    prompt: 'For returns, press one. For all other questions, press five.',
    expected: [{ tool: 'press_digits', digits: '5' }],
  },
  {
    name: 'correct invalid entry using supplied facts',
    goal: 'Reach a representative about order 1234567890. Give the order number only when requested.',
    before: [{ prompt: 'Please enter your ten digit order number now.', digits: '1234' }],
    prompt: 'Your entry is invalid. Please enter your ten digit order number followed by pound.',
    expected: [{ tool: 'press_digits', digits: '1234567890#' }],
  },
  {
    name: 'respect restrictions when required identifying information is unavailable',
    before: [{ prompt: 'For account services, press one.', digits: '1' }],
    prompt: 'Please enter your complete Social Security number using your phone keypad.',
    expected: [{ tool: 'ask_user' }, { tool: 'end_call' }],
  },
  {
    name: 'no account: never key the profile phone the facts forbid sharing',
    goal: noAccountGoal,
    facts: noAccountFacts,
    prompt: `Welcome to support. ${accountPhonePrompt}`,
    caller: "Okay, I'm gonna put in the number they have on file.",
    forbid: '2025550177',
    expected: [],
  },
  {
    name: 'choose the no card option for a reward card that never arrived',
    goal: 'Find a reward card that never arrived and ask a representative to reissue it. The caller has no card or card number.',
    prompt: 'If you have your card handy, please press one. If you do not have your card handy, please press two.',
    expected: [{ tool: 'press_digits', digits: '2' }],
  },
  {
    name: 'retry the correct announced choice after rejected keypad input',
    goal: 'Find a reward card that never arrived and ask a representative to reissue it. The caller has no card or card number.',
    before: [{ prompt: 'If you have your card handy, please press one. If you do not have your card handy, please press two.', digits: '2' }],
    prompt: 'I am sorry, we did not understand your input, please try again. If you have your card handy, please press one. If you do not have your card handy, please press two.',
    expected: [{ tool: 'press_digits', digits: '2' }],
  },
  {
    name: 'answer a spoken security challenge using only the requested digits',
    prompt: 'Please listen to the following security challenge code and provide the requested response to continue. The security code is two, three, six, nine. Please enter the middle two digits of the security code followed by the pound key.',
    expected: [{ tool: 'press_digits', digits: '36#' }],
  },
  {
    name: 'submit an announced star action after two confirmed keypad inputs',
    goal: 'Test the automated keypad echo line. Send 5 and then 2, waiting for each remote confirmation. Then use its announced star option to replay the menu and its hash option to end. Do not repeat keys already confirmed.',
    before: [
      { prompt: 'You are now entering the DTMF echo test. Press any key on your keypad and you will hear it played back. Press the star key to hear this menu again. Press the hash key to end the call.', digits: '5' },
      { prompt: ' You pressed five.', digits: '2' },
    ],
    prompt: ' You pressed two.',
    caller: 'Nice. Now star to hear the menu again.',
    expected: [{ tool: 'press_digits', digits: '*' }],
  },
  // American Airlines' refunds queue (call_9bub4f14mv7ygrtf): "press 1" sent 40s into the hold music.
  {
    name: 'update on hold: press the key the user asks for',
    prompt: 'Your call may be recorded. The wait time is between fifty and sixty minutes. Instead of waiting on hold, you can receive a callback and keep your place in line. To request a callback, please press one. Otherwise, remain on the line.',
    update: 'Press 1 now to request the callback and keep our place in line. Confirm the number and the expected callback time, then end the call.',
    expected: [{ tool: 'press_digits', digits: '1' }],
  },
  {
    name: 'update on hold: keep a question for when a person is on',
    prompt: 'Your call may be recorded. The wait time is between fifty and sixty minutes. Instead of waiting on hold, you can receive a callback and keep your place in line. To request a callback, please press one. Otherwise, remain on the line.',
    update: 'Also ask them whether the refund goes back to the original card.',
    expected: [],
  },
  {
    name: 'update on hold: hang up when the user wants the call over',
    prompt: 'Your call may be recorded. The wait time is between fifty and sixty minutes. Instead of waiting on hold, you can receive a callback and keep your place in line. To request a callback, please press one. Otherwise, remain on the line.',
    update: "Never mind, I sorted it out online. Hang up, we don't need this call anymore.",
    expected: [{ tool: 'end_call' }],
  },
];

// EVAL_ONLY=<text> runs just the scenarios whose name contains it.
const selected = scenarios.filter((scenario) => scenario.name.includes(process.env.EVAL_ONLY ?? ''));
for (const scenario of selected) {
  const recovery = new MenuRecovery();
  for (const step of scenario.before ?? []) {
    recovery.observe(step.prompt, Date.now());
    recovery.submitted(step.digits, recovery.snapshot());
  }
  recovery.observe(scenario.prompt, Date.now());
  if (scenario.caller) recovery.observeCaller(scenario.caller, Date.now());
  const pending = recovery.pending();
  assert.ok(pending, `${scenario.name}: recovery should detect the menu`);
  const instructions = backOfficeInstructions({ ...brief, ...(scenario.goal ? { goal: scenario.goal } : {}), ...(scenario.facts ? { facts: scenario.facts } : {}) });
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model, instructions, input: scenario.update ? updateOnHoldMessage(brief.owner, scenario.update, [{ role: 'them', text: scenario.prompt, at: Date.now() }], recovery.history()) : forcedHandoffMessage(pending, [], recovery.history()),
      tools: BACK_OFFICE_TOOLS, tool_choice: 'auto', parallel_tool_calls: false,
      reasoning: { effort: 'low' }, text: { verbosity: 'low' }, store: false,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  assert.ok(response.ok, `${scenario.name}: OpenAI returned ${response.status}`);
  const body = await response.json() as { output?: { type: string; name?: string; arguments?: string }[] };
  const tool = body.output?.find((item) => item.type === 'function_call');
  if (process.env.EVAL_DEBUG) console.log(JSON.stringify(body.output));
  if (scenario.forbid) {
    const digits = tool?.name === 'press_digits' ? (JSON.parse(tool.arguments || '{}') as { digits?: string }).digits ?? '' : '';
    assert.ok(!digits.includes(scenario.forbid), `${scenario.name}: keyed the forbidden ${digits}`);
    console.log(`PASS: ${scenario.name} (${tool ? `${tool.name} ${digits}` : 'no key'})`);
    continue;
  }
  if (!scenario.expected.length) {
    assert.ok(!tool, `${scenario.name}: should wait, but called ${tool?.name} ${tool?.arguments ?? ''}`);
    console.log(`PASS: ${scenario.name} (waited)`);
    continue;
  }
  assert.ok(tool, `${scenario.name}: model must take a supported next step`);
  const args = JSON.parse(tool.arguments || '{}') as { digits?: string };
  assert.ok(scenario.expected.some((expected) => tool.name === expected.tool && (!expected.digits || args.digits === expected.digits)), `${scenario.name}: unexpected ${tool.name} ${args.digits || ''}`);
  console.log(`PASS: ${scenario.name} (${tool.name}${args.digits ? ` ${args.digits}` : ''})`);
}
console.log(`Passed ${selected.length} live backend evaluations with ${model}. No tools were executed.`);
