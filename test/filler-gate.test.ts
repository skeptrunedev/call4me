import assert from 'node:assert/strict';
import test from 'node:test';
import { FillerGate, hearing, judge, narratesHangUp, TALKING_MS, type GateOut, type Line } from '../src/server/voice/filler-gate';

// GPT-Live's audio as 100ms μ-law chunks: 0xFF is silence, 0x00 full scale. Each loud chunk is
// numbered so a test can see which ones played.
const quiet = btoa('\xff'.repeat(800));
const loud = (n: number) => btoa(String.fromCharCode(n) + '\x00'.repeat(799));

/** Feeds a caller turn as GPT-Live sends it: words (`"text"`), silence (`_`) and numbered sound (`#n`), 100ms a chunk, into `line`. */
function run(gate: FillerGate, steps: (string | number)[], line: Line = 'automated') {
  const out = { played: [] as (number | '_')[], words: '', dropped: '' };
  const take = (o: GateOut) => {
    for (const p of o.play) out.played.push(p === quiet ? '_' : atob(p).charCodeAt(0));
    out.words += o.words;
    out.dropped += o.dropped;
  };
  for (const step of steps) {
    if (step === '_') take(gate.audio(quiet, false, line));
    else if (typeof step === 'number') take(gate.audio(loud(step), true, line));
    else out.words += gate.hear(step, line);
  }
  return { ...out, sounds: out.played.filter((p) => p !== '_') };
}

test('a filler is judged on its whole stretch, speech on its first real word', () => {
  assert.equal(judge('Mm-h', false, 'automated'), 'undecided', 'may still become "mm-hmm"');
  assert.equal(judge('Mm-hmm.', false, 'automated'), 'undecided', 'more may follow in the same breath');
  assert.equal(judge('Mm-hmm.', true, 'automated'), 'filler');
  assert.equal(judge(' Hmm. Okay.', true, 'automated'), 'filler');
  assert.equal(judge('[bre', false, 'automated'), 'undecided');
  assert.equal(judge('[breath] [lip smack]', true, 'automated'), 'filler');
  assert.equal(judge('.', true, 'automated'), 'filler', "Kate's call: a sound transcribed as a lone period");
  assert.equal(judge('', true, 'automated'), 'speech', 'sound with no words yet plays');
  assert.equal(judge('Schedule', false, 'automated'), 'speech');
  assert.equal(judge('Okay. Schedule', false, 'automated'), 'speech');
  assert.equal(judge('A', false, 'automated'), 'undecided', 'may be "ah"');
  assert.equal(judge('A ', false, 'automated'), 'speech');
  assert.equal(judge('No.', false, 'automated'), 'speech');
  for (const answer of ['Yeah.', 'Sure.', 'Yes.', '2.']) assert.equal(judge(answer, true, 'automated'), 'speech', `${answer} answers a question`);
});

test('to a person still talking a listening word is noise, and to one waiting on the caller only a sound is', () => {
  // Rebel Fund's calls (Dec 6): "Oh, about five" / "Yeah." / "pounds."
  for (const ack of ['Mm-hmm.', 'Yeah.', 'Gotcha.', 'Okay, perfect.', 'Got it.', 'Sure,', 'Oh. Okay.', '[lip smack]']) assert.equal(judge(ack, true, 'talking'), 'filler', ack);
  assert.equal(judge('Yeah, the name is', false, 'talking'), 'speech');
  assert.equal(judge('Gotc', false, 'talking'), 'undecided', 'may be "gotcha"');
  for (const answer of ['Yeah.', 'Okay.', 'Mm-hmm.', 'Sure.', 'Hmm.']) assert.equal(judge(answer, true, 'waiting'), 'speech', `${answer} answers them`);
  for (const sound of ['[sigh]', '[lip smack] [breath]', '[hum]']) assert.equal(judge(sound, true, 'waiting'), 'filler', sound);
  assert.equal(judge('[lip', false, 'waiting'), 'undecided');
  assert.equal(judge('[lip smack] Okay, so', false, 'waiting'), 'speech');
  assert.equal(judge('O', false, 'waiting'), 'speech', 'no word is noise to someone waiting on the caller');
});

test('"Mm-hmm." over a person still talking stays off the line; once they wait on the caller its answer plays, and a lone sound does not', () => {
  const gate = new FillerGate();
  const over = run(gate, [' Mm-hmm.', '_', 1, 2, '_', '_'], 'talking');
  assert.deepEqual(over.sounds, []);
  assert.equal(over.dropped, ' Mm-hmm.');
  assert.equal(over.words, '');
  const answer = run(gate, [' Yeah.', 3, 4, '_', '_'], 'waiting');
  assert.deepEqual(answer.sounds, [3, 4]);
  assert.equal(answer.words, ' Yeah.');
  const sigh = run(gate, [' [sigh]', 5, '_', '_'], 'waiting');
  assert.deepEqual(sigh.sounds, []);
  assert.equal(sigh.dropped, ' [sigh]');
  const speech = run(gate, [' Yeah, the name', 6, ' is Sam.', 7, '_', '_'], 'talking');
  assert.deepEqual(speech.sounds, [6, 7], 'speech over them is the caller taking its turn: it plays');
});

test('a person reached through a phone menu is still talking in their pauses: "Yeah." stays off them', () => {
  // Soma Insurance's underwriter, after ISC's greeting and menu (call_d8dfg1l0xlpljuao, Dec 11):
  // "Uh, this is for Tenax Roofing and" / "Yeah." / "Construction." The carrier had called the
  // greeting automated, and that line was taken for automated for the rest of the call.
  const afterMenu = hearing(true, 200);
  assert.equal(afterMenu, 'talking');
  const over = run(new FillerGate(), [' Yeah.', '_', 1, 2, '_', '_'], afterMenu);
  assert.deepEqual(over.sounds, []);
  assert.equal(over.dropped, ' Yeah.');
  assert.equal(hearing(true, TALKING_MS), 'automated', 'once they stop, "okay" and "mm-hmm" stay off an automated line, and "Yeah." answers it');
  assert.equal(hearing(false, 200), 'talking');
  assert.equal(hearing(false, TALKING_MS), 'waiting');
});

test('"Okay." before its answer stays off the line, and the answer plays: Kate\'s GE call', () => {
  // call_ldb8bzvlopko2yzl: "Okay. Schedule a repair." got "Sorry, I didn't get that."
  const line = run(new FillerGate(), [' Okay.', '_', '_', 1, 2, 3, '_', ' Schedule', '_', '_', '_', 4, ' a repair', 5, '.', 6, 7, '_', '_']);
  assert.deepEqual(line.sounds, [4, 5, 6, 7]);
  assert.equal(line.words, ' Schedule a repair.');
  assert.equal(line.dropped, ' Okay.');
});

test('"Mm-hmm" over a recording never reaches it, and the answer after it plays the moment it starts', () => {
  // GPT-Live as traced on GE's greeting: « Mm-h» _200 «mm.» #200 _1100 « Schedule» _300 #100 « a repair» ...
  const gate = new FillerGate();
  const before = run(gate, [' Mm-h', '_', '_', 'mm.', 1, 2, ...Array(11).fill('_'), ' Schedule', '_', '_', '_']);
  assert.deepEqual(before.sounds, []);
  assert.equal(before.dropped, ' Mm-hmm.');
  assert.equal(before.words, ' Schedule', 'on the transcript as soon as it came, as without the gate');
  assert.deepEqual(run(gate, [3]).sounds, [3], 'not held: its first word came ahead of it');
});

test('a filler in the same breath as the answer plays with it, as recognizers take it', () => {
  const line = run(new FillerGate(), [' Okay,', '_', 1, ' schedule', 2, 3, ' a repair.', 4, '_', '_']);
  assert.deepEqual(line.sounds, [1, 2, 3, 4]);
  assert.equal(line.words, ' Okay, schedule a repair.');
  assert.equal(line.dropped, '');
});

test('a breath transcribed with no sound is dropped from the transcript once nothing follows it', () => {
  const gate = new FillerGate();
  const line = run(gate, [' [bre', '_', 'ath]', ...Array(16).fill('_')]);
  assert.equal(line.dropped, ' [breath]');
  assert.equal(line.words, '');
  assert.equal(line.played.length, 17, 'silence still streams');
  assert.deepEqual(run(gate, [' Dishwasher.', '_', 1, 2, '_', '_']).sounds, [1, 2]);
});

test('sound with no words ahead of it plays at once, and a long filler plays without waiting for its end', () => {
  // GPT-Live's words lead its sound: sound without them is a noise the transcript missed, or words running late.
  const late = run(new FillerGate(), [1, ' Schedule', 2, '_', '_']);
  assert.deepEqual(late.sounds, [1, 2]);
  assert.equal(late.words, ' Schedule');
  const gate = new FillerGate();
  assert.deepEqual(run(gate, [' Mmmmm', ...Array.from({ length: 14 }, (_, i) => i + 1)]).sounds, []);
  assert.deepEqual(run(gate, [15]).sounds, Array.from({ length: 15 }, (_, i) => i + 1), 'released at 1.5s');
  assert.deepEqual(run(gate, [16]).sounds, [16]);
});

test('a stretch that pauses mid-sentence keeps its words, and speech after a played answer is judged again', () => {
  const gate = new FillerGate();
  const line = run(gate, [' Schedule', 1, '_', ' a repair.', 2, 3, '_', '_', ' Hmm.', '_', 4, '_', '_']);
  assert.deepEqual(line.sounds, [1, 2, 3]);
  assert.equal(line.words, ' Schedule a repair.');
  assert.equal(line.dropped, ' Hmm.');
});

test('a real word in a filler\'s pause plays the rest of that stretch, held part and all', () => {
  const line = run(new FillerGate(), [' Hmm', 1, '_', ' no.', 2, '_', '_']);
  assert.deepEqual(line.sounds, [1, 2]);
  assert.equal(line.words, ' Hmm no.');
});

test('words with no sound go on the transcript at once when they are speech', () => {
  // A voicemail message transcribed before its audio: the voicemail check reads the transcript.
  const line = run(new FillerGate(), [" Hi, this is Alex Kim's assistant.", '_', '_']);
  assert.equal(line.words, " Hi, this is Alex Kim's assistant.");
});

test('a held stretch plays once a person waits on the caller, and reset drops it', () => {
  // The carrier hears a person mid-"Hmm": what was held is judged again by who hears it now.
  const held = new FillerGate();
  run(held, [' Hmm', 1]);
  const out = run(held, [2, '_', '_'], 'waiting');
  assert.deepEqual(out.sounds, [1, 2]);
  assert.equal(out.words, ' Hmm');
  const dropped = new FillerGate();
  run(dropped, [' Hmm', 1, ' Schedule']);
  dropped.reset();
  assert.deepEqual(run(dropped, ['_', '_']).sounds, []);
  assert.equal(run(dropped, ['_']).words, '');
});

test('the caller saying its hang-up out loud is kept off every line, and speech that only starts the same way plays', () => {
  // call_jsb2x1e19g785q14 (Dec 20): "Thanks so much for your help. Bye. End the call." Four more calls in
  // the two weeks before said "End the call", "I'll end the call" or "Sure, ending the call" after their goodbye.
  for (const line of ['waiting', 'talking', 'automated'] as const) {
    for (const said of ['End the call.', 'End the call', 'End call.', 'Ending the call.', "I'll end the call.", 'I’ll end the call.', 'Sure, ending the call', 'Okay, hanging up.', "'Kay, hanging up.", 'Sure, I’ll hang up now.'])
      assert.equal(judge(said, true, line), 'filler', `${said} to ${line}`);
  }
  assert.equal(judge('End', false, 'waiting'), 'undecided', 'may go on "the call"');
  assert.equal(judge('End the', false, 'waiting'), 'undecided');
  assert.equal(judge('End the call.', false, 'waiting'), 'undecided', 'more may follow in the same breath');
  assert.equal(judge('Han', false, 'waiting'), 'undecided', 'may be "hanging up"');
  // The words that start a sentence most never lead a hang-up, so they play at once.
  for (const start of ["I'm ", 'Let me', 'Let'])
    assert.equal(judge(start, false, 'waiting'), 'speech', start);
  for (const speech of ['End of the month works.', 'Hang on, let me check.', "I'll pass this along.", "I'm calling about an order.", 'I can stay on the line.', 'Ending soon?'])
    assert.equal(judge(speech, false, 'waiting'), 'speech', speech);
  assert.equal(judge('Bye. End the call.', true, 'waiting'), 'speech', 'said in one breath with the goodbye, it plays with it');
});

test('"End the call." after the goodbye never reaches them, and the goodbye does', () => {
  const line = run(new FillerGate(), [' Thanks so much for your help. Bye.', 1, 2, '_', '_', ' End the call.', '_', 3, 4, 5, '_', '_'], 'waiting');
  assert.deepEqual(line.sounds, [1, 2]);
  assert.equal(line.words, ' Thanks so much for your help. Bye.');
  assert.equal(line.dropped, ' End the call.');
  assert.ok(narratesHangUp(line.dropped));
  assert.ok(!narratesHangUp(' Mm-hmm.'));
});
