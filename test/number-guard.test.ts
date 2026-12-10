import assert from 'node:assert/strict';
import test from 'node:test';
import { correction, NumberGuard, numbersToRead, spokenDigits, spokenNumbers } from '../src/server/voice/number-guard';

const said = (guard: NumberGuard, ...deltas: string[]) => deltas.flatMap((d) => guard.caller(d));
/** A stretch of call, line by line, and the misreads the guard finds in it. */
const talk = (guard: NumberGuard, lines: [who: 'caller' | 'them', text: string][]) => lines.flatMap(([who, text]) => (who === 'caller' ? guard.caller(text) : (guard.them(text), [])));

test('spoken numbers come out as the digits said, word by word or in groups', () => {
  assert.deepEqual(spokenNumbers('So it is reservation seven seven four seven two, case zero eight one four seven zero three. The train'), [
    { digits: '77472', closed: true },
    { digits: '0814703', closed: true },
  ]);
  assert.deepEqual(spokenNumbers('reservation seven seven four, seven two two. And the case'), [{ digits: '774722', closed: true }]);
  assert.deepEqual(spokenNumbers('it is seven seven four dash seven two two'), [{ digits: '774722', closed: false }]);
  assert.deepEqual(spokenNumbers('policy A triple zero six eight four nine zero.'), [{ digits: '00068490', closed: true }]);
  assert.deepEqual(spokenNumbers('case twenty three, zero two, eight, two.'), [{ digits: '230282', closed: true }]);
  assert.deepEqual(spokenNumbers('five oh three, double four'), [{ digits: '50344', closed: false }]);
  assert.deepEqual(spokenNumbers('Oh, sure, sorry. It is 104337495.'), [{ digits: '104337495', closed: true }]);
  assert.deepEqual(spokenNumbers('policy A000684902, on the 3rd'), [{ digits: '000684902', closed: true }]);
  // "Oh" opening a sentence is not a zero, and "nineteenth" is not a digit.
  assert.deepEqual(spokenNumbers('Oh, one zero four'), [{ digits: '104', closed: false }]);
  assert.deepEqual(spokenNumbers('on November nineteenth, twenty twenty six.'), [{ digits: '2026', closed: true }]);
  // A hundred is a quantity, not digits: nothing from it is judged.
  assert.deepEqual(spokenNumbers('about eight hundred dollars'), []);
  assert.equal(spokenDigits('08141703'), 'zero eight one four, one seven zero three');
  assert.equal(spokenDigits('774722'), 'seven seven four, seven two two');
  assert.equal(spokenDigits('2482625256'), 'two four eight, two six two, five two five six');
  assert.match(correction('774722'), /"Sorry, let me say that again: seven seven four, seven two two\."/);
});

test("a call's numbers are the ones in its task, facts and callback number, as written and as spoken", () => {
  const known = numbersToRead(['Get a refund for reservation 774722 (case 08141703).', 'Policy A000684902. Phone on file (415) 555-0123. Train 774 on Nov 19, 2026, $58.00.'], ['+12482621234']);
  for (const n of ['774722', '08141703', '000684902', '4155550123', '12482621234', '2482621234']) assert.ok(known.includes(n), n);
  for (const n of ['774', '2026', '5800', '19']) assert.ok(!known.includes(n), n);
  // An address's street number and an ordinal street are two things, not one number.
  assert.deepEqual(numbersToRead(['a studio at 2290 3rd St, or 359 20th Ave, viewing at 5pm'], []), []);
});

test('a count in brackets after a number is an aside, not more of its digits', () => {
  // call_7bvdab7a3c9h7hc0, Dec 10: the brief listed "Orders: BBY01-… (two of the cards) and BBY01-…
  // (one card)". Read on through the bracket, the second order number took the "one" as a last
  // digit. Our caller dropped a repeated 3 reading it to Best Buy, and the correction had it say the
  // order number again with a 1 on the end.
  const known = numbersToRead(['Orders: BBY01-806611118842 (two of the cards) and BBY01-807722229915 (one card). Read order numbers slowly.'], []);
  for (const n of ['01806611118842', '01807722229915']) assert.ok(known.includes(n), n);
  for (const n of ['018066111188422', '018077222299151']) assert.ok(!known.includes(n), n);
  const guard = new NumberGuard(known);
  assert.deepEqual(said(guard, 'Two were on order BBY01-8 0 6 6 1 1 1 1 8 8 4 2. And the third card was on order BBY01-8 0 7 7 2 2 2 9 9 1 5. '), [
    { said: '0180772229915', number: '01807722229915' },
  ]);
});

test('the reservation Amtrak could not find is caught and corrected, and the case number with it', () => {
  // call_g6i3d5xx6h2vss6m, Nov 30: "seven seven four seven two" for 774722 every time, and the case
  // number without its second 1. The agent said it was only five characters and never found it.
  const guard = new NumberGuard(numbersToRead(['reservation 774722, case 08141703'], []));
  const misses = said(guard, 'So it is for reservation seven seven four seven', ' two', '. Case zero eight one four seven zero three.');
  assert.deepEqual(misses, [
    { said: '77472', number: '774722' },
    { said: '0814703', number: '08141703' },
  ]);
});

test('a number read right, in any grouping, is left alone', () => {
  const guard = new NumberGuard(numbersToRead(['confirmation 104337495'], ['+12482621234']));
  assert.deepEqual(said(guard, 'confirmation number is one zero four, three three seven, four nine five. Thanks'), []);
  assert.deepEqual(said(guard, 'Oh, sure, sorry. It is one zero four three three seven four nine five.'), []);
  assert.deepEqual(said(guard, 'You can reach us at two four eight, two six two, one two three four.'), []);
  // Still coming in: judged once it is finished, not on its first digits.
  assert.deepEqual(said(guard, 'that is one zero four three three'), []);
  assert.deepEqual(said(guard, ' seven four nine five.'), []);
});

test('a number that can be heard as ours is ours: "eight thirty seven" is 8-30-7 as much as 8-37', () => {
  // call_u694mtp76b385cj1: the callback number 830-779-8333.
  assert.deepEqual(said(new NumberGuard(['8307798333']), 'You can reach us at eight thirty seven seven nine eight three three three. Thanks.'), []);
  // call_xb16spvdq60nzlp2 said "eighty thirty-three" for its 8333: wrong however it's heard.
  assert.equal(said(new NumberGuard(['8307798333']), 'You can reach us at eight thirty seven seventy-nine eighty thirty-three. Thank you.').length, 1);
});

test('the misreads from November are each caught', () => {
  const cases: [string, string][] = [
    ['104337495', 'confirmation number is one zero four three three seven four nine under the name'], // hotel, call_f2jc6m3yg3t0xt9b
    ['20262704000032', 'claim number two zero two six two seven zero four zero zero zero three two.'], // Delta Dental, call_5urdlqectaq96pq9
    ['000684902', 'policy A triple zero six eight four nine zero. And'], // CAA, call_w56prfctmxb17eli
    ['88219227', 'We have case eight eight two one nine two two and reference'], // call_q3a1a890e0vcbapw
    ['23028202', 'case twenty three, zero two, eight, two. Thanks'], // Delta's Medallion line, call_x7hn7x46d24ucmki
    ['7379832612', 'Please call Nick back at, seven-three-seven, nine-eight three, two -six-one-one with availability'], // a voicemail, call_fjeknxaumxgsfzr3
    ['97702', 'near Bend, Oregon nine seven seven zero zero two has any lifts'], // call_fr35xc0rayh9ebyk
  ];
  for (const [number, words] of cases) {
    const misses = said(new NumberGuard([number]), words);
    assert.equal(misses.length, 1, words);
    assert.equal(misses[0].number, number);
  }
});

test('their "mm-hmm", or digits said back, in the middle of a number does not split it', () => {
  // Readings from November, each right, each heard as two numbers when their words ended ours.
  assert.deepEqual(talk(new NumberGuard(['6292524297']), [['caller', '(six'], ['them', 'number'], ['caller', 'two nine) (two five two) (four two nine seven).']]), []);
  assert.deepEqual(talk(new NumberGuard(['8165696']), [['caller', "Sure. It's eight,"], ['them', ', please'], ['caller', 'one, six, five, six, nine, six.']]), []);
  assert.deepEqual(talk(new NumberGuard(['4755587009']), [['caller', 'Four'], ['them', 'four seven five, nine'], ['caller', 'seven five, five five eight, seven zero zero nine.']]), []);
});

test('a number cut off by their turn was never finished, so it is not judged', () => {
  // call_uxm812fmock5o0nn: an automated line talked on over our caller reading a phone number out.
  const guard = new NumberGuard(['2482625256']);
  assert.deepEqual(talk(guard, [['caller', 'two four eight, two six two, five two'], ['them', 'Please enter the area code and phone number'], ['caller', 'Five six. Sorry.']]), []);
  // Said again in full and wrong, it is.
  assert.equal(said(guard, 'It is two four eight, two six two, five two six. ').length, 1);
});

test('the end of a number, read on purpose, is not a misread', () => {
  // call_prnst09gw5xaooc9: "the last six are three four zero two zero three" for 0340203.
  assert.deepEqual(said(new NumberGuard(['0340203']), 'Yeah, the last six are three four zero two zero three. '), []);
  assert.equal(said(new NumberGuard(['0340203']), 'The account is three four zero two zero three. ').length, 1);
});

test("numbers that aren't near one we were given are not ours to correct", () => {
  const guard = new NumberGuard(['774722', '08141703']);
  // A different number entirely, a short one, and one matching another number we were given.
  assert.deepEqual(said(guard, 'my zip is nine four one one zero. Train seven seven four. Case zero eight one four one seven zero three.'), []);
  assert.deepEqual(new NumberGuard(['22903']).caller('a studio at twenty two ninety Third Street. '), []);
});

test('each number is corrected at most twice, so a caller that keeps misreading it never loops', () => {
  const guard = new NumberGuard(['774722']);
  for (let i = 0; i < 2; i++) assert.equal(said(guard, 'seven seven four seven two. ').length, 1);
  assert.deepEqual(said(guard, 'seven seven four seven two. '), []);
});

test('a number they gave us, read back, is theirs even when it is one off ours', () => {
  // Claim numbers run in sequence: a new one can be a digit off the one in the brief.
  const guard = new NumberGuard(['20262704000032']);
  guard.them('Your new claim number is 2026 2704 0000 33.');
  assert.deepEqual(said(guard, 'Got it, two zero two six two seven zero four zero zero zero zero three three. Thanks'), []);
});

test('a call with no numbers in its task has nothing to check', () => {
  const guard = new NumberGuard(numbersToRead(['Book a table for two at 7:30 pm on Friday, under Sam.'], []));
  assert.deepEqual(talk(guard, [['caller', 'Hi, a table for two at seven thirty please. '], ['them', 'Sure, what name is that under?']]), []);
});

test('phone numbers count with and without their country code', () => {
  const known = numbersToRead([], ['+442071234567']);
  assert.ok(known.includes('442071234567') && known.includes('02071234567'), known.join());
  assert.deepEqual(said(new NumberGuard(known), 'Call me back on zero two zero, seven one two three, four five six seven. '), []);
});

test('a phone number written into the task with its country code may be read without it', () => {
  // call_tqrakm2fja3cihok, Dec 4: the facts said "phone number: +1914…" and our caller read it the
  // way a US number is read, ten digits. Judged against the eleven, that was "a digit missing": it
  // was told to say it again twice, "one nine one four…", and said the sorry line twice over.
  const known = numbersToRead(['DOB 04/27/2000\nphone number: +12482625256\nnew patient'], []);
  assert.ok(known.includes('12482625256') && known.includes('2482625256'), known.join());
  const guard = new NumberGuard(known);
  assert.deepEqual(said(guard, 'Phone number two four eight, two six two, five two five six. '), []);
  assert.deepEqual(said(guard, 'That is one, two four eight, two six two, five two five six. '), []);
  // Spaced or dashed after the plus, it is still a phone number.
  assert.ok(numbersToRead(['call back on +44 20 7123 4567'], []).includes('02071234567'));
  assert.ok(numbersToRead(['cell +1-248-262-5256'], []).includes('2482625256'));
  // Its national reading a digit short is still a misread.
  assert.deepEqual(said(new NumberGuard(known), 'Phone number two four eight, two six two, five two five. '), [{ said: '248262525', number: '2482625256' }]);
});
