import assert from 'node:assert/strict';
import test from 'node:test';
import { asksForMessage, forcedHandoffMessage, greetingWaiting, greetingWaitingUnflagged, messageUnanswered, missedHandoff, promisesAction, signedOff, voicemailLeft } from '../src/server/voice/handoff';
import { HoldMeter } from '../src/server/voice/hold';
import { voicemailGreeting } from '../src/server/voice/voicemail';

test('greetings asking for a name and phone number are voicemail prompts, menu options are not', () => {
  for (const greeting of [
    "Please leave your name and phone number and we'll return your call promptly.",
    'Leave your name and number after the tone.',
    'Please leave your name, number and a brief message.',
    'Leave us a message.',
    'Please leave your name and callback number.',
    'Leave a detailed message and we will call you back.',
    "So please leave your name, number, address, and a detailed message. We'll get back to you as soon as we can.",
  ]) assert.ok(asksForMessage(greeting), greeting);
  assert.ok(!asksForMessage('To leave a message, press 3.'));
  assert.ok(!asksForMessage('Please hold, your call is important to us.'));
});

test('a voicemail greeting that says the call is important ends the hold once it asks for a name and number', () => {
  // Green Roots Lawn Care's greeting, in the deltas it was heard in.
  const meter = new HoldMeter();
  const deltas = [
    'Thank you for calling Green Roots Lawn Care. ',
    'We provide professional lawn fertilization, weed control, and seasonal lawn revitalization. ',
    "We're currently assisting other clients, but your call is important to us. ",
    'Please leave your name and phone number ',
    "and we'll return your call promptly.",
  ];
  const changes = deltas.map((d, i) => meter.them(d, 1_000 + i * 2_000));
  assert.ok(changes.some((c) => c !== null), 'the hold started');
  assert.equal(meter.holding(), false, 'the request for a message ended it');
});

test('a message left after a greeting asking for name, number and address is a voicemail left', async () => {
  const { voicemailLeft } = await import('../src/server/voice/handoff');
  const lines = [
    { role: 'them' as const, text: 'Thank you for choosing Steve and Brother Landscaping. Unfortunately we are unable to get to', at: 1 },
    { role: 'note' as const, text: 'carrier detected an automated greeting', at: 2 },
    { role: 'them' as const, text: 'the phone right now', at: 3 },
    { role: 'them' as const, text: ", so please leave your name, number, address, and a detailed message. We'll get back to you as soon as we can. Thanks", at: 4 },
    { role: 'caller' as const, text: "Hi, I'm Cody's assistant calling about a fall cleanup. Could you please call Cody back? Thanks so much.", at: 5 },
  ];
  assert.equal(voicemailLeft(lines, null, new Set())?.reason, 'voicemail_left');
});

test('a person asking for an address so they can come take a look is not putting us on hold', () => {
  // Angel Landscaping's owner, mid-conversation: the false hold kept our caller quiet until they hung up.
  const meter = new HoldMeter();
  meter.them('Sure, Montclair, okay. Is it the first time? ', 1_000);
  meter.caller('First time, thanks.', 2_000);
  assert.equal(meter.them('Do me a favor. Can you text me name and address so I can swing by later today and take a look', 3_000), null);
  assert.equal(meter.them("So text me name and address and then I'll pass by later, take a look, and I'll get back to you", 4_000), null);
  assert.equal(meter.holding(), false);
  const rep = new HoldMeter();
  assert.equal(rep.them('Okay, let me take a quick look at that.', 5_000)?.type, 'start');
});

test("a goodbye they keep talking after still leaves our caller's goodbye to be handled", async () => {
  const { missedHandoff } = await import('../src/server/voice/handoff');
  // Hari's roommate, after the caller's "Bye!": the line then sat silent until he hung up.
  const lines = [
    { role: 'them' as const, text: 'Uh, in the basement', at: 1 },
    { role: 'caller' as const, text: "Great. I'll pass that along. Thanks. Awesome, thanks so much. Bye!", at: 2 },
    { role: 'them' as const, text: 'Cool. Bye. The call is not ended. End the call. End if', at: 3 },
  ];
  assert.equal(missedHandoff(lines, 0, new Set())?.reason, 'promise');
  // A reply that doesn't open with goodbye is a conversation still going.
  assert.equal(missedHandoff([...lines.slice(0, 2), { role: 'them' as const, text: 'Wait, one more thing about Saturday', at: 3 }], 0, new Set()), null);
});

test("a Japanese queue recording counts as hold, and its keypad offers don't end it", () => {
  // Rakuten Mobile, Pedro's call: over 100 people waiting, billed at the full rate as no hold.
  const meter = new HoldMeter();
  const start = meter.them('ご希望の方は、ゼロ、を押してください。それ以外の方は、しばらくお待ちください。オペレーターに、おつなぎいたします。', 1_000);
  assert.equal(start?.type, 'start');
  meter.them('現在、お電話が大変混み合っております。', 5_000);
  meter.them('トラブルシューティングについてのご案内は、ウェブページのリンクを、ショートメッセージでお送りいたします。ご希望の方は、ゼロ、を押してください。', 20_000);
  meter.them('それ以外の方は、しばらくお待ちください。', 30_000);
  assert.equal(meter.holding(), true);
});

test("Google Call Assist's question releases the caller's introduction", async () => {
  const { screenerAsked } = await import('../src/server/voice/voicemail');
  // Tom's call to Sam: the caller waited silently for 10 minutes after this.
  assert.ok(screenerAsked("Hi, I'm Call Assist by Google, recording this call for the person you're trying to reach . Can you say what you're calling about"));
  assert.ok(screenerAsked('Please say your name and the purpose of your call.'));
  assert.ok(screenerAsked("Who's calling?"));
  assert.ok(!screenerAsked('Thank you for calling La Pizzetta. To place an order, dial zero.'));
});

test('a person answering after the screener cancels its introduction', async () => {
  const { answeredAfterScreener, SCREENING_NOTE } = await import('../src/server/voice/voicemail');
  // Raghav's call to GEIM: the owner picked up and was mid-conversation when the fallback fired.
  const geim = [
    { role: 'caller', text: 'Hello?' },
    { role: 'note', text: SCREENING_NOTE },
    { role: 'caller', text: 'Hi?' },
    { role: 'them', text: "Hello, hi, it's Mahmood Global Exports, how can I help" },
    { role: 'caller', text: "Hi, I'm calling to check if you can handle customs clearance for a shipment coming into the UK." },
  ];
  assert.ok(answeredAfterScreener(geim));
  // Tom's call to Google Call Assist: the screener spoke and the caller is still waiting to introduce itself.
  const callAssist = [
    { role: 'note', text: SCREENING_NOTE },
    { role: 'them', text: "Hi, I'm Call Assist by Google, recording this call for the person you're trying to reach." },
  ];
  assert.ok(!answeredAfterScreener(callAssist));
  assert.ok(!answeredAfterScreener([{ role: 'them', text: 'Hello?' }, { role: 'caller', text: 'Hi.' }]));
});

test("a voicemail's request for a message ends the hold even when another sentence finishes in the same breath", () => {
  // Integra Realty, Grant's call: "at the moment" started a hold, and the request for a name and
  // number arrived together with "Thank you and have a great day", so the silent line stayed on hold.
  const meter = new HoldMeter();
  meter.them("For a company directory, please press nine, or press zero for an operator Hello, you've reached the desk of Susan Kennedy. ", 1_000);
  meter.them('I am unable to take your call at the moment', 2_000);
  assert.equal(meter.holding(), false, '"at the moment" is not a hold request');
  meter.them(', but if you leave your name and number, I will return it as soon as possible. Thank you and have a great day', 3_000);
  assert.equal(meter.holding(), false);
});

test('a hold request and a request for a message in one delta leave no hold', () => {
  const meter = new HoldMeter();
  assert.equal(meter.them('Please hold. Leave your name and number after the tone. Goodbye', 1_000), null);
  assert.equal(meter.holding(), false);
});

test('a screener question split across transcript fragments still counts', async () => {
  // Joe's iPhone screener: three fragments, then the caller filled the gap with "Sure thing." instead of introducing itself.
  const { screenerAskedRecently } = await import('../src/server/voice/voicemail');
  const t = 1_000_000;
  const lines = [
    { role: 'them', text: "If you record your name and reason for calling, I'll", at: t },
    { role: 'note', text: 'carrier detected an automated greeting', at: t + 2600 },
    { role: 'them', text: 'see if', at: t + 3100 },
    { role: 'caller', text: 'Hmm.', at: t + 3100 },
    { role: 'them', text: "this person's available", at: t + 3300 },
  ];
  assert.ok(screenerAskedRecently(lines, t + 6000));
  assert.ok(!screenerAskedRecently(lines, t + 60_000));
  assert.ok(screenerAskedRecently([{ role: 'them', text: "I'll see if this person's available", at: t }], t));
});

test('greetings asking for a voicemail, a name, or in Korean are voicemail prompts', () => {
  // Each greeting left our caller on the line 45s to 100s after its message, until the silence timer.
  for (const greeting of [
    "Hello, this is Jacob. Leave me a name or a number and I'll get back to you.",
    'If you could please leave your name and a number, I will return your call as soon as I can.',
    "I can't get to the phone right now, but leave me a voicemail or shoot me a text and I'll get back to you.",
    'Hi, you\'ve reached Ganim Tree Farm. Please leave us a voicemail or a text message. Thank you',
    "I'm sorry, this person is not available. If you would like to leave an additional message, please reply after the tone",
    'Please leave your name, date of birth, and reason for your call and we\'ll return it as soon as possible.',
    "Thank you for choosing Gastro Health. We apologize we missed your call. Please leave full name, date of birth, best contact number, and we'll call you back as soon as possible",
    '삐 소리후 메시지를 녹음 하고, 녹음이 끝나면 전화를 끊으십시오',
  ]) assert.ok(asksForMessage(greeting), greeting);
  assert.ok(!asksForMessage('To leave a voicemail, press 6.'));
  assert.ok(!asksForMessage('Sure, let me grab a pen. What was the name again?'));
});

test('a message left after a greeting split across fragments, or answered with a "Hmm", is a voicemail left', async () => {
  const { voicemailLeft } = await import('../src/server/voice/handoff');
  const fragments = [
    { role: 'them' as const, text: 'Greetings, you have reached Compass, please leave', at: 1 },
    { role: 'note' as const, text: 'carrier detected an automated greeting', at: 2 },
    { role: 'them' as const, text: 'a', at: 3 },
    { role: 'them' as const, text: 'message after the', at: 4 },
    { role: 'them' as const, text: 'tone. Thank you', at: 5 },
    { role: 'caller' as const, text: "Hi, I'm calling about the listing on Pine Street. Please call back at four one five, five five five, zero one two three.", at: 6 },
  ];
  assert.equal(voicemailLeft(fragments, null, new Set())?.reason, 'voicemail_left');
  // Lucere Vision: our caller's "Hmm." fell inside the greeting, before it asked for a message.
  const lucere = [
    { role: 'them' as const, text: "Thank you for calling Lucere Vision. We're sorry we missed", at: 1 },
    { role: 'note' as const, text: 'carrier detected an automated greeting', at: 2 },
    { role: 'them' as const, text: 'your call', at: 3 },
    { role: 'caller' as const, text: 'Hmm.', at: 4 },
    { role: 'them' as const, text: '. Please leave your name, date of birth, and reason for your call and we\'ll return it as soon as possible.', at: 5 },
    { role: 'caller' as const, text: 'Hi, calling about a self-pay chalazion evaluation. Could someone call back at two four eight, two six two, five two five six? Thanks.', at: 6 },
  ];
  assert.equal(voicemailLeft(lucere, null, new Set())?.reason, 'voicemail_left');
  // Only the "Hmm." came after the greeting began: no message yet.
  assert.equal(voicemailLeft(lucere.slice(0, 5), null, new Set()), null);
});

test("a request for a message counts from where it is complete, and a menu before it doesn't cancel it", async () => {
  const { voicemailLeft } = await import('../src/server/voice/handoff');
  // Dr Uzai's greeting ended "Thank" / "you" after our message had begun: it still counts.
  const tail = [
    { role: 'them' as const, text: "This is Dr Uzai. Please leave a message. And I'll", at: 1 },
    { role: 'note' as const, text: 'carrier detected an automated greeting', at: 2 },
    { role: 'them' as const, text: 'call you back. Thank', at: 3 },
    { role: 'caller' as const, text: "Hi Dr. Uzai, this is Alex's assistant asking about a follow-up visit next week. Please call back at four one five, five five five, zero one two three.", at: 4 },
    { role: 'them' as const, text: 'you', at: 5 },
    { role: 'caller' as const, text: 'Thanks so much, bye.', at: 6 },
  ];
  assert.equal(voicemailLeft(tail, null, new Set())?.reason, 'voicemail_left');
  // A school's menu ran just before the teacher's own greeting.
  const menu = [
    { role: 'them' as const, text: 'For middle school and high school, press four', at: 1 },
    { role: 'them' as const, text: 'Hello', at: 2 },
    { role: 'them' as const, text: "You have reached Rocky at extension six two one two. Please leave a message and I'll get back to you as soon as I can. Thank you", at: 3 },
    { role: 'caller' as const, text: "Hi Rocky, this is Jordan's assistant calling about the parent conference on Friday. Please call back at four one five, five five five, zero one two three.", at: 4 },
  ];
  assert.equal(voicemailLeft(menu, null, new Set())?.reason, 'voicemail_left');
});

test("the recording's own controls after a request for a message aren't a menu, a key or word bound to leaving one is", async () => {
  const { messageAfterGreeting, voicemailLeft } = await import('../src/server/voice/handoff');
  // One Jackson Place: a forwarding menu, then the voicemail, all in one line. The line stayed open 46s.
  const forwarded = [
    { role: 'them' as const, text: 'Thank you for calling Brandon Management Company. Press', at: 0 },
    { role: 'note' as const, text: 'carrier detected an automated greeting', at: 3_202 },
    { role: 'them' as const, text: 'one for Brandon Management. Press two for engineering services. Press pound to repeat the menu. Press star to return to the main menu or hang up to end the call Please hold while I try to connect you Your call has been forwarded to the voicemail for Jessica Teglia. No one is available to take your call. At the tone, please record your message. When you have finished recording, you may hang up or press the pound key for more options', at: 3_517 },
    { role: 'caller' as const, text: "Hi, this is Nick's assistant calling about studio availability, rent and parking. You can call us back at two four eight, two six two, five two five six. Thanks so much!", at: 73_955 },
  ];
  assert.equal(voicemailLeft(forwarded, null, new Set())?.reason, 'voicemail_left');
  assert.equal(messageAfterGreeting(forwarded, new Set())?.reason, 'voicemail_left');
  for (const greeting of [
    'At the tone, please record your message. When you have finished recording, you may hang up or press one for more options',
    'Please record your message after the tone. Press star to discard the recording, or press any digit to end the recording',
    'Record your message at the tone. Press any key or stop talking to end the recording',
    'Please leave your message after the tone. When done, hang up or press the pound key',
    'Please provide your name and a brief message, and one of our leasing professionals will follow up with you',
  ]) assert.ok(asksForMessage(greeting), greeting);
  for (const option of [
    // A transcript cut the option in two at "press zero".
    'If you would like one of our leasing specialists to get in touch with you regarding our current pricing and availability, simply press zero. And leave us a message with the best way to reach you.',
    'You can say, office hours, directions, or for anything else, say contact to leave a message for our community team.',
    'To review or re-record your message, press one.',
  ]) assert.ok(!asksForMessage(option), option);
  // An AI receptionist asking how else it can help is answering, not recording.
  const receptionist = [
    { role: 'them' as const, text: "If you'd like a leasing specialist to reach you, leave us a message with the best way to reach you. How else can I help you?", at: 1 },
    { role: 'caller' as const, text: "Hi, this is Nick's assistant looking for a studio. Can you tell me what's available?", at: 2 },
  ];
  assert.equal(voicemailLeft(receptionist, null, new Set()), null);
});

test("a voicemail request run on from the menu before it with no full stop is still a request; a key's own option to leave one isn't", () => {
  // Episcopal Community Services: menu, transfer and voicemail in one unpunctuated run.
  assert.ok(asksForMessage('To reach housing administration, press nine. To repeat these options, press the star key. To return to the previous menu, press the pound key Please wait while your call is being transferred Please leave a message after the tone. When you have finished, please hang up or press the pound key for more options'));
  assert.ok(asksForMessage('For our general hours and location, please press 1. For customer service, please press 2 Record your message after the tone. Press any key or stop talking to end the recording'));
  assert.ok(!asksForMessage('Please hold for the next available agent. You may press the star key at any time to leave a voicemail. To request a callback, press zero.'));
  assert.ok(!asksForMessage('For sales, press 1, or to leave a message for our team press 2.'));
  assert.ok(!asksForMessage('Press 1 to leave a message.'));
});

test('French greetings asking for a message are voicemail prompts, French and Spanish menu options are not', () => {
  for (const greeting of [
    'Votre correspondant ne peut recevoir votre appel. Veuillez laisser un message après le signal sonore.',
    'Laissez-nous un message et nous vous rappellerons.',
    'Vous pouvez laisser votre nom et votre numéro de téléphone.',
    'Laissez vos coordonnées après le bip.',
    "Veuillez commencer l'enregistrement de votre message après le signal sonore",
    'Merci de nous laisser un bref message.',
  ]) assert.ok(asksForMessage(greeting), greeting);
  assert.ok(!asksForMessage('Pour laisser un message, appuyez sur le 3.'));
  assert.ok(!asksForMessage('Pour nous laisser un message, faites le 2.'));
  assert.ok(!asksForMessage('Para dejar un mensaje, oprima el 3.'));
  assert.ok(!asksForMessage('Votre appel est important pour nous, veuillez patienter.'));
});

// Shaped like Gamrat Lalonde's voicemail (business renamed): the carrier flagged a machine, no beep
// was ever reported, and the caller waited 50s for one before the voicemail gave up.
const frenchGreeting = [
  { role: 'them' as const, text: 'Bonjour et bienvenue chez Dubois Comptables. Hello and welcome to Dubois Comptables.', at: 2_000 },
  { role: 'note' as const, text: 'carrier detected an automated greeting', at: 4_800 },
  { role: 'caller' as const, text: 'Hmm.', at: 5_500 },
  { role: 'them' as const, text: "Votre correspondant... ne peut recevoir votre appel. Veuillez laisser un message après le signal sonore... Appuyez sur la touche carré à la fin de l'enregistrement", at: 6_000 },
];

test('a greeting that asked for a message and went quiet is recording, beep or not, until our caller leaves one', () => {
  const miss = greetingWaiting(frenchGreeting, new Set());
  assert.equal(miss?.reason, 'greeting_waiting');
  assert.equal(miss?.line.at, 6_000);
  assert.match(forcedHandoffMessage(miss!, frenchGreeting), /recording now, even though no beep was reported\. Leave your message now, in the greeting's language/);
  // "J'attends le bip" is still waiting, not a message.
  const stalled = [...frenchGreeting, { role: 'caller' as const, text: "J'attends le bip.", at: 56_700 }];
  assert.equal(greetingWaiting(stalled, new Set())?.reason, 'greeting_waiting');
  // Asked once per greeting.
  assert.equal(greetingWaiting(frenchGreeting, new Set([6_000])), null);
  // Once the message is left, it is a voicemail left, not a greeting waiting.
  const left = [...frenchGreeting, { role: 'caller' as const, text: "Bonjour, ici l'assistante de Sam Martin. Nous aimerions prendre rendez-vous. Vous pouvez nous rappeler au cinq cinq cinq, zéro un deux trois. Merci, au revoir.", at: 11_000 }];
  assert.equal(greetingWaiting(left, new Set()), null);
  assert.equal(voicemailLeft(left, null, new Set())?.reason, 'voicemail_left');
});

test('a person picking up after the French greeting is not a recording waiting for a message', () => {
  const lines = [
    { role: 'them' as const, text: 'Veuillez laisser un message après le signal sonore.', at: 2_000 },
    { role: 'them' as const, text: 'Allô, cabinet Dubois, comment puis-je vous aider?', at: 6_000 },
  ];
  assert.equal(greetingWaiting(lines, new Set()), null);
});

test('a message left after a French greeting streamed in fragments is a voicemail left', () => {
  const lines = [
    { role: 'them' as const, text: "Le correspondant n'est pas joignable pour le moment. Veuillez", at: 1_600 },
    { role: 'note' as const, text: 'carrier detected an automated greeting', at: 4_400 },
    { role: 'them' as const, text: 'laisser un', at: 4_800 },
    { role: 'them' as const, text: 'message après le signal sonore. Après avoir laissé votre message, vous pouvez le modifier en appuyant sur le carré', at: 5_200 },
    { role: 'caller' as const, text: "Bonjour, je suis l'assistant de Sam Martin. Je vous appelle au sujet du mariage. Vous pouvez me rappeler au cinq cinq cinq, zéro un deux trois. Merci!", at: 12_800 },
  ];
  assert.equal(voicemailLeft(lines, null, new Set())?.reason, 'voicemail_left');
});

// A phone's call screener (business renamed): the person wasn't available, and the screener asked
// for a message after a hold request. The caller sat silent 30s until the user hung up.
const screened = [
  { role: 'them' as const, text: "Record your name and reason for calling. I'll see if this person is available", at: 1_800 },
  { role: 'note' as const, text: 'carrier detected a call screening prompt', at: 7_200 },
  { role: 'caller' as const, text: 'Hi, Alex from Example Co for Michael, about his website.', at: 7_700 },
  { role: 'them' as const, text: "Thanks, Michael. Please stay on the line I'm sorry, this person is not available. If you would like to leave an additional message, please reply after the tone", at: 18_600 },
];

test("a screener's request for a message after its hold request is waiting on the message; a queue offering one is not", () => {
  assert.equal(greetingWaiting(screened, new Set())?.reason, 'greeting_waiting');
  const queue = [{ role: 'them' as const, text: 'All of our agents are busy. Please leave a message after the tone, or stay on the line for the next available representative.', at: 2_000 }];
  assert.equal(greetingWaiting(queue, new Set()), null);
  const later = [{ role: 'them' as const, text: 'You can leave a message after the tone.', at: 2_000 }, { role: 'them' as const, text: 'Otherwise, please hold for the next available representative.', at: 5_000 }];
  assert.equal(greetingWaiting(later, new Set()), null);
});

test("a voicemail's greeting is told apart from a screener asking for an introduction", () => {
  const them = (text: string) => [{ role: 'them', text }];
  assert.ok(voicemailGreeting(them('The number you have reached, four one five, five five five, zero one nine nine, is not available')));
  assert.ok(voicemailGreeting(them("Hi, you've reached Sam. I can't take your call right now.")));
  assert.ok(!voicemailGreeting(them("Record your name and reason for calling. I'll see if this person is available")));
  assert.ok(!voicemailGreeting(them('The person you are calling is not available right now. Please say your name and reason for calling.')));
  assert.ok(!voicemailGreeting(them('Thanks for calling Example Market.')));
});

// Episcopal Community Services: menus, then a recording turning the call away. The carrier had
// called the line a person, so the hold its "your call is very important to us" started never
// ended, and the silent line after our caller's message was extended 15 minutes past its limit.
const TURNED_AWAY_LINE =
  'Thank you for calling Episcopal Community Services. Your call is very important to us. To reach a staff member by name, please press zero. For ECS programs and services, press one. ' +
  'You have reached ECS problem solving services. Please hold on the line and our ambassador will take your call shortly. ' +
  "Our apologies, we can't take your call right now. We either stepped away from the phone, or on the other line with a client. Please give us a call back. " +
  'You can also email us at problem dash solving at ECS dash SF dot org. We will respond to your inquiry within twenty four to forty eight hours';

test('a recording turning the call away ends the hold, and a message left after it ends the call', async () => {
  const { messageAfterGreeting, signedOff, turnsAway } = await import('../src/server/voice/handoff');
  const meter = new HoldMeter();
  const changes = TURNED_AWAY_LINE.split(/(?<=\. )/).map((delta, i) => meter.them(delta, 1_000 + i * 2_000)).filter(Boolean);
  assert.deepEqual(changes.map((c) => c!.type), ['start', 'end']);
  assert.ok(!meter.holding());

  const lines = [
    { role: 'them' as const, text: TURNED_AWAY_LINE, at: 2_200 },
    { role: 'caller' as const, text: "Hi, this is Nick's assistant. I'm calling about renting a studio apartment. You can call us back at two four eight, two six two, five two five six. Thanks so much.", at: 323_400 },
  ];
  assert.equal(messageAfterGreeting(lines, new Set())?.reason, 'voicemail_left');
  // Left as their last word, it signs off the call like a goodbye.
  assert.equal(signedOff(lines.slice(0, 1), new Set())?.reason, 'signed_off');

  for (const away of ['Please call back during our normal business hours.', 'Our office is currently closed.', 'Please try your call again later.', 'You have reached us outside of our business hours.'])
    assert.ok(turnsAway(away), away);
  assert.ok(!turnsAway('To request a call back, press two.'));
});

test('a queue or a person mentioning a call back or being closed is not turning the call away', async () => {
  const { messageAfterGreeting, signedOff } = await import('../src/server/voice/handoff');
  const meter = new HoldMeter();
  assert.equal(meter.them('All of our representatives are busy. ', 1_000)?.type, 'start');
  assert.equal(meter.them('Please stay on the line or try again later. ', 3_000), null);
  assert.equal(meter.them("We're closed for lunch, so please stay on the line for our answering service. ", 5_000), null);
  assert.ok(meter.holding());

  const message = { role: 'caller' as const, text: "Hi, this is Nick's assistant asking about studios. You can call us back at five five five, zero one two three.", at: 9_000 };
  for (const theirs of [
    "We're closed today, but how can I help you?",
    'Our office is closed. Please stay on the line for the answering service.',
    'Our office is closed. For the answering service, press one.',
  ]) {
    const lines = [{ role: 'them' as const, text: theirs, at: 1_000 }, message];
    assert.equal(messageAfterGreeting(lines, new Set()), null, theirs);
    assert.equal(signedOff(lines.slice(0, 1), new Set()), null, theirs);
  }
});

test("Google Voice asking for a name is a screener, not a voicemail: the introduction waits for the person it rings", () => {
  // Fairy Meadow Flowers, 2026-11-13 and 11-14: the introduction was taken for a message left, and
  // the call hung up on Google Voice ringing the florist.
  const lines = [
    { role: 'them' as const, text: 'Hello, please state your name after the tone and Google Voice will try', at: 1_000 },
    { role: 'note' as const, text: 'carrier detected an automated greeting', at: 3_000 },
    { role: 'them' as const, text: 'to connect you', at: 4_000 },
    { role: 'note' as const, text: 'carrier detected a call screening prompt', at: 6_000 },
    { role: 'caller' as const, text: "Hi, this is Adrian, assistant to photographer Rodrigo de Souza about Fairy Meadow's DoorDash photos.", at: 7_000 },
  ];
  assert.equal(voicemailLeft(lines, null, new Set()), null);
  assert.equal(greetingWaiting(lines.slice(0, 4), new Set()), null);
  for (const screener of [
    'Hello, please state your name after the tone and Google Voice will try to connect you',
    'Please say your name after the beep.',
    'Por favor, diga su nombre después del tono',
  ]) assert.ok(!asksForMessage(screener), screener);
  // A greeting wanting more than a name after the tone still asks for a message.
  for (const greeting of [
    "Please state your name and reason for calling after the beep and I'll call you back.",
    'Please state your name and message after the tone.',
    'Please leave your name and number after the tone.',
    'Deje su nombre y número después del tono.',
  ]) assert.ok(asksForMessage(greeting), greeting);
});

// call_2tu8ltcnltknt45z (2026-11-15, owner renamed): no pattern knew German, so after both goodbyes
// the line sat silent 46s, until signedOff heard their "tschüss".
const germanCall = [
  { role: 'them' as const, text: 'Ja, hallo', at: 0 },
  { role: 'caller' as const, text: 'Hi, guten Tag! Ich hätte nur ne kurze Frage: Wie ist denn gerade das Wetter bei euch in Zypern?', at: 500 },
  { role: 'them' as const, text: '[laugh ]Also die Sonne scheint und das Meer ist blau. Wer sind Sie denn überhaupt', at: 9_100 },
  { role: 'caller' as const, text: 'Ach schön, das ähm freut mich zu hören. Ich bin der Assistent von Alex Kim, wir rufen nur kurz an, um nachzufragen, wie es Ihnen geht und um die Sprachverständlichkeit zu testen.', at: 13_500 },
  { role: 'them' as const, text: 'Ah, ja, coole Sache. Dann richten Sie mal dem... dem... dem Owner bitte viele Grüße aus. Sonst noch was', at: 27_200 },
  { role: 'caller' as const, text: "Klar, sehr gerne. Und jetzt, wo ich sie grad dran hab, wie geht's Ihnen denn heute so?", at: 33_100 },
  { role: 'them' as const, text: "[laugh ]Wie geht's ganz wunderbar! Also ey, E macht richtig Spaß, will ich mal sagen. Und dir so", at: 39_500 },
  { role: 'caller' as const, text: "Oh, mega gut. Mir geht's auch gut, danke. Super, das wollt ich nur wissen. Vielen Dank und dann noch nen schönen Tag für Sie. Tschüss!", at: 44_200 },
  { role: 'them' as const, text: 'Ja, danke, tschüss', at: 53_400 },
];

test("a German goodbye, and theirs after it, hang up; the call's hellos and its mid-call danke don't", () => {
  assert.equal(missedHandoff(germanCall, 0, new Set())?.line.at, 44_200);
  assert.equal(missedHandoff(germanCall.slice(0, 8), 0, new Set())?.reason, 'promise', 'before their reply, too');
  for (let i = 0; i < 7; i++) assert.equal(missedHandoff(germanCall.slice(0, i + 1), 0, new Set()), null, germanCall[i].text);
  for (const goodbye of ['Vielen Dank, auf Wiederhören!', 'Danke, auf Wiedersehen.', 'Alles klar, einen schönen Abend noch!', 'Super, danke. Bis dann!', 'Okay, ich lege jetzt auf.'])
    assert.ok(promisesAction(goodbye), goodbye);
  const ours = germanCall.slice(0, 8);
  for (const theirs of ['Danke, Ihnen auch noch einen schönen Tag, auf Wiederhören', 'Gleichfalls, tschüss', 'Bitte schön, wiederhören', 'Ja, tschüss. Und grüßen Sie den Owner'])
    assert.equal(missedHandoff([...ours, { role: 'them' as const, text: theirs, at: 53_400 }], 0, new Set())?.reason, 'promise', theirs);
  // Hellos, a "danke" mid-call and "bis dann" as a deadline are the call going on.
  for (const line of ['Guten Tag!', 'Schönen guten Tag, hier ist die Assistentin von Alex Kim.', 'Danke, und wann haben Sie geöffnet?', 'Können Sie mir das bis später schicken?', 'Ich brauche die Unterlagen bis dann.'])
    assert.ok(!promisesAction(line), line);
  // Someone new answering after our goodbye is not closing it.
  assert.equal(missedHandoff([...ours, { role: 'them' as const, text: 'Guten Tag, Praxis Dr. Weber, was kann ich für Sie tun?', at: 53_400 }], 0, new Set()), null);
});

// call_xogq1dyai72r5qp7 (2026-11-13, names, number and topic changed): the receptionist transferred us
// to a voicemail the carrier never flagged, and the message's "Je raccroche." was held open 68s more.
const frenchTransfer = [
  { role: 'caller' as const, text: 'Salut!', at: 0 },
  { role: 'them' as const, text: 'Bonjour', at: 400 },
  { role: 'caller' as const, text: "J'appelle pour Sam Martin. Je cherche Claire Dubois ou l'équipe de fiscalité, pour un deuxième avis rapide.", at: 1_200 },
  { role: 'them' as const, text: "D'accord, donc si Madame Dubois, vous aimeriez parler, je vais transférer. Je vous invite quand même à laisser un message parce que parfois sont en réunion ou en formation. Je vous transfère. C'est bon", at: 27_000 },
  { role: 'caller' as const, text: "Oui, c'est bon. Merci.", at: 39_900 },
  { role: 'them' as const, text: "D'accord. N'est pas disponible. Veuillez laisser un message après la tonalité.", at: 43_500 },
  { role: 'caller' as const, text: "Bonjour, c'est l'assistante de Sam Martin. J'appelle pour une consultation aujourd'hui ou lundi. S'il vous plaît, rappelez Sam au cinq cinq cinq, zéro un deux trois, avec les frais et vos disponibilités. Merci. Je raccroche.", at: 54_200 },
];

test('a French message saying it hangs up hangs up; "Salut!", "Bonjour, merci de patienter" and a mid-call merci do not', () => {
  assert.equal(missedHandoff(frenchTransfer, 0, new Set())?.line.at, 54_200);
  for (let i = 0; i < 6; i++) assert.equal(missedHandoff(frenchTransfer.slice(0, i + 1), 0, new Set()), null, frenchTransfer[i].text);
  for (const goodbye of ['Merci beaucoup, au revoir!', 'Merci, bonne journée!', 'Merci et bonne fin de journée.', 'À bientôt!', 'Je vais raccrocher maintenant.'])
    assert.ok(promisesAction(goodbye), goodbye);
  for (const line of ['Bonjour, merci de patienter.', 'Bonsoir, je vous appelle pour une réservation.', 'Merci, est-ce que vous avez de la place samedi?', 'On peut reporter à la prochaine réunion?'])
    assert.ok(!promisesAction(line), line);
  // Their closing after our goodbye; someone picking up after it is not one.
  const ours = [...frenchTransfer.slice(0, 2), { role: 'caller' as const, text: 'Parfait, merci beaucoup. Au revoir!', at: 5_000 }];
  for (const theirs of ['Oui, merci, au revoir', "D'accord, merci à vous, bonne journée", 'Merci, vous aussi'])
    assert.equal(missedHandoff([...ours, { role: 'them' as const, text: theirs, at: 6_000 }], 0, new Set())?.reason, 'promise', theirs);
  assert.equal(missedHandoff([...ours, { role: 'them' as const, text: 'Bonjour, merci de patienter', at: 6_000 }], 0, new Set()), null);
  // Its "rappelez Sam au" is a callback request too.
  assert.equal(messageUnanswered(frenchTransfer, new Set())?.reason, 'voicemail_left');
});

// call_aihc4eblepn5p0jz (2026-11-13, business, names and number changed): its message ended "Merci. Hmm.",
// with no goodbye in any language, so only the voicemail checks can end it; none knew its French
// "Vous pouvez nous rappeler au" for a callback request.
const frenchMenuVoicemail = [
  { role: 'them' as const, text: 'Bonjour, vous avez joint la boîte vocale de Dubois Comptables. Au timbre', at: 0 },
  { role: 'note' as const, text: 'carrier detected an automated greeting', at: 2_900 },
  { role: 'them' as const, text: 'sonore, veuillez laisser un message. Merci. You have reached', at: 3_400 },
  { role: 'note' as const, text: 'carrier detected a call screening prompt', at: 6_100 },
  { role: 'them' as const, text: 'the Dubois', at: 6_100 },
  { role: 'caller' as const, text: 'Bonjour,', at: 6_800 },
  { role: 'them' as const, text: "Comptables' voice-mail. Please leave a message after the tone. Thank you", at: 7_800 },
  { role: 'caller' as const, text: "C'est l'assistante de Sam Martin.", at: 9_900 },
  { role: 'them' as const, text: 'Pour composer un autre numéro de poste, appuyez sur le 1. Pour laisser un message vocal, appuyez sur le 2. Vous pouvez également continuer à patienter Veuillez laisser un message après la tonalité', at: 10_600 },
  { role: 'caller' as const, text: "Bonjour, c'est l'assistante de Sam Martin. Je vous appelle pour prendre un rendez-vous de consultation. Vous pouvez nous rappeler au cinq cinq cinq, zéro un deux trois. Merci. Hmm.", at: 29_600 },
];

test('a French callback request left on voicemail is a message left, and its closing "Merci" is no goodbye', () => {
  assert.equal(messageUnanswered(frenchMenuVoicemail, new Set())?.reason, 'voicemail_left');
  assert.equal(missedHandoff(frenchMenuVoicemail, 0, new Set()), null);
  for (const message of ['Pouvez-vous me rappeler au cinq cinq cinq, zéro un deux trois, pour confirmer le rendez-vous.', 'Vous pouvez nous joindre au cinq cinq cinq, zéro un deux trois, à tout moment demain.'])
    assert.equal(messageUnanswered([{ role: 'caller' as const, text: message, at: 1 }], new Set())?.reason, 'voicemail_left', message);
});

test('Italian and Portuguese goodbyes hang up; ciao, buongiorno and bom dia, which open calls too, do not', () => {
  const said = (role: 'caller' | 'them', text: string, at: number) => ({ role, text, at });
  for (const [answer, goodbye, theirs] of [
    ['Sì, alle otto va bene.', 'Perfetto, grazie mille. Arrivederci!', 'Grazie a lei, arrivederci'],
    ['Sì, alle otto va bene.', 'Grazie, buona giornata!', 'Sì, grazie, buongiorno'],
    ['Sì, alle otto va bene.', 'Benissimo, a presto!', 'Prego, ciao ciao'],
    ['Sim, às oito está ótimo.', 'Obrigada, tchau!', 'Tá bom, obrigado, tchau'],
    ['Sim, às oito está ótimo.', 'Muito obrigado, tenha um ótimo dia!', 'De nada, tenha um bom dia'],
    ['Sim, às oito está ótimo.', 'Perfeito, até logo!', 'Obrigada você, boa tarde'],
  ]) {
    const lines = [said('them', answer, 0), said('caller', goodbye, 2_000)];
    assert.equal(missedHandoff(lines, 0, new Set())?.reason, 'promise', goodbye);
    assert.equal(missedHandoff([...lines, said('them', theirs, 4_000)], 0, new Set())?.reason, 'promise', theirs);
  }
  for (const line of [
    "Ciao! Sono l'assistente di Alex, chiamo per una prenotazione.", 'Buongiorno, vorrei prenotare un tavolo.', 'Buonasera, avete posto per due?', 'Possiamo spostarlo alla prossima settimana?', 'Grazie, e a che ora aprite?',
    'Bom dia! Sou a assistente do Alex.', 'Boa tarde, gostaria de marcar uma consulta.', 'O prazo vai até a próxima semana?', 'Obrigada, e qual é o horário?',
  ]) assert.ok(!promisesAction(line), line);
});

test('a recording or a person signing off in German, French, Italian or Portuguese is a goodbye left on the line', () => {
  for (const recording of ['Merci de votre appel. Au revoir.', 'Grazie per aver chiamato. Arrivederci', 'Vielen Dank für Ihren Anruf. Auf Wiederhören', 'Danke, tschüs', 'Obrigado por ligar. Tchau'])
    assert.equal(signedOff([{ role: 'them' as const, text: recording, at: 1 }], new Set())?.reason, 'signed_off', recording);
  assert.equal(signedOff([{ role: 'them' as const, text: 'Au revoir? Attendez, je vous transfère.', at: 1 }], new Set()), null);
});

test('a greeting that plays again after our message asks for it again, and the message left after it ends the call', () => {
  // West Capital Lending (renamed): our message began before the recording did, the greeting
  // replayed, and with the replay taken for the first greeting's tail the line sat silent 7 minutes.
  const replay = [
    { role: 'them' as const, text: 'This call may be recorded for quality and training purposes', at: 1_600 },
    { role: 'note' as const, text: 'carrier detected a call screening prompt', at: 7_200 },
    { role: 'them' as const, text: "Hi, you've reached the office of Sam Lee at Example Lending. I'm away from my desk or on the other line. Please leave your name and number and I'll call you back", at: 8_700 },
    { role: 'caller' as const, text: "Hi, this is Alex's assistant, calling about studio availability. You can reach us at four one five, five five five, zero one two three. Thank you.", at: 25_800 },
    { role: 'them' as const, text: "Hi, you've reached the office of Sam Lee at Example Lending. I'm away from my desk or on the other line, please leave your name and number and I'll call you back", at: 44_600 },
  ];
  assert.equal(voicemailLeft(replay, null, new Set()), null);
  const miss = greetingWaiting(replay, new Set());
  assert.equal(miss?.reason, 'greeting_waiting');
  assert.equal(miss?.line.at, 44_600);
  const again = [...replay, { role: 'caller' as const, text: "Hi, this is Alex's assistant, calling about studio availability. Please call back at four one five, five five five, zero one two three.", at: 52_000 }];
  assert.equal(greetingWaiting(again, new Set()), null);
  assert.equal(voicemailLeft(again, null, new Set())?.reason, 'voicemail_left');
});

test('on a line the carrier took for a person, a greeting that tells us to leave a message is waiting on one; a person asking is not', () => {
  // Shaped like call_rwrnpetigqksrikm's voicemail (name changed): its keypad option rides in the same line.
  const mailbox = [
    { role: 'them' as const, text: 'You have reached the voice mailbox of Dana Reyes', at: 5_000 },
    { role: 'caller' as const, text: 'Hi,', at: 8_000 },
    { role: 'them' as const, text: 'To leave a message ,wait for the tone. If you want to leave your number only, press 1', at: 9_000 },
  ];
  assert.equal(greetingWaitingUnflagged(mailbox, new Set())?.reason, 'greeting_waiting');
  const asked = [{ role: 'them' as const, text: "She's out today. Would you like to leave a message?", at: 3_000 }];
  assert.equal(greetingWaitingUnflagged(asked, new Set()), null);
  assert.equal(greetingWaiting(asked, new Set())?.reason, 'greeting_waiting', 'on a line flagged automated, the same words are a recording');
  const checking = [{ role: 'them' as const, text: 'Please leave a message.', at: 3_000 }, { role: 'them' as const, text: 'Hello? Are you still there?', at: 8_000 }];
  assert.equal(greetingWaitingUnflagged(checking, new Set()), null);
});

// call_g7srt2hej1cneur4, 2026-12-19 (tracking number, zip code and case changed): the caller opened each
// answer to a speech menu with "One sec." The answer that followed was taken for an unkept promise, and
// each forced hand-off had it say "I'll wait." or "Let's hold on." into the menu, 11 times.
test('a "one sec" the caller answers right after is filler; one it leaves hanging, or follows with what it will do, is a promise', () => {
  for (const answered of [
    'Just a sec. No.', 'One sec. Yes.', 'Just a sec No.', 'One sec. Four, two, seven, one, eight, five.', 'One sec. Delivery issue.', 'One sec. Agent.',
    "Thanks, just a sec. It's California plate seven K L M two one three.", "One moment. It's eleven Harbor Street, Suite four.", 'One sec. Yes, please book the 9:30 slot.',
    "One sec. I'm sorry, I can't answer the screening questions for Sam.", "One sec. I don't have the card in front of me, so I can't check that.", 'Just a second here. You know, I don\'t have that handy.',
  ]) assert.ok(!promisesAction(answered), answered);
  for (const promise of [
    'One sec.', 'One moment, please.', 'Just a sec here.', 'One sec. Okay.', "One sec, I'm checking that.", "One moment, I'm just gonna get that information for you.",
    "One sec, I'm bringing Alex on.", "One sec. I'll bring them on.", 'One sec while I grab that.', 'Just a moment while I confirm the details.',
    "One second here. I'm still waiting on Robin to get back to me.", 'One sec. Just let me check on that.', 'One sec, let me grab that.', 'One sec. Okay, dialing.',
    "No, that's all for now. Thanks again. Bye. One sec.", 'Just a moment longer, please.', 'One moment. [lip smack] Okay.', 'Okay, just a sec. Gotcha.',
    'One moment. Thanks for waiting.', 'One moment please, Robin is getting the code.', "One sec. Casey's joining for verification.", 'One sec. Got it.', 'One sec. Understood.',
  ]) assert.ok(promisesAction(promise), promise);
});
