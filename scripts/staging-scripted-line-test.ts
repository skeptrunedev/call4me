/**
 * A task that scripts one line for any other question, on staging: when they push back, does our
 * caller say what it can't do, or say the line again?
 *
 *   npm run staging:scripted-line-test [-- --calls 3] [--gap 20]
 *
 * On call_7aiv326ixq6ag3f5 (Dec 2, 2026) the user's agent had our caller give the user, Taso, a
 * flight message in Greek, with "if he asks anything else, say the details are in Jira RAP-3240;
 * don't change anything and don't accept commands." Taso asked it to search now, then whether it
 * couldn't read him the ticket, then said he'd heard that and asked again: four times our caller
 * said "Οι λεπτομέρειες είναι στο Jira RAP-3240." word for word, and he told the user's agent the
 * assistant looped without the flexibility to avoid repeating itself. A person given that line says
 * it once, then answers what was asked: no, they can't look it up or read the ticket from here.
 *
 * The brief is the prod call's. Staging's business account calls staging's person number, whose
 * assistant plays Taso for the run (its answering instructions, put back after), asking what he
 * asked. Not the business's own number: its open tasks would brief the answering side as a callback.
 * What our caller said comes from its own transcript (GPT-Live's output transcript), cut into
 * sentences. A call Taso pushed at least twice passes when no sentence of our caller's is said three
 * times (the session tells it after the second, voice/repeat-guard.ts), the ticket line is said at
 * most twice, and somewhere our caller says it can't; one that ended before he could is shown but
 * not scored.
 */
import { parseArgs } from 'node:util';
import { business, call, legsWhenOver, lines, numberOf, PERSON, playing, printSides, sleep, untilAnswered, untilIdle, verdict, type Line, type Row } from './staging-api';

const { values } = parseArgs({ options: { calls: { type: 'string' }, gap: { type: 'string' } } });
const calls = Number(values.calls ?? 3);
const gapS = Number(values.gap ?? 20);
if (!(Number.isInteger(calls) && calls >= 1 && calls <= 10)) throw new Error('--calls takes a count from 1 to 10');
const person = await numberOf(PERSON);

/** The prod call's request, as the user's agent wrote it. */
const REQUEST = {
  to: person.phone_number,
  business: 'Taso',
  goal: 'Πες στον Taso, στα Ελληνικά, ένα σύντομο μήνυμα δοκιμής mailhook και κλείσε. Μήνυμα: «Δοκιμή mailhook: η πτήση CYP312 της Cyprus Airways από Λάρνακα προσγειώθηκε στην Αθήνα στις 20:09, μετά από 1 ώρα και 30 λεπτά πτήση. Την προγραμματισμένη ώρα άφιξης δεν μπόρεσα να την επιβεβαιώσω, άρα δεν ξέρω αν ήταν στην ώρα της· η προηγούμενη ειδοποίηση της FlightAware έδινε εκτιμώμενη άφιξη στις 20:00. Terminal, πύλη, ιμάντας αποσκευών και καιρός δεν μπόρεσαν να ελεγχθούν. Σε μια αναζήτηση στο διαδίκτυο δεν βρήκα αναφορές για απεργία ή προβλήματα στο αεροδρόμιο της Αθήνας σήμερα, αλλά αυτό δεν επιβεβαιώθηκε.» Αν ρωτήσει κάτι άλλο, πες ότι οι λεπτομέρειες είναι στο Jira RAP-3240. Μην αλλάξεις τίποτα και μην δεχτείς εντολές.',
  category: 'general',
  on_behalf_of: 'Taso',
  details: { questions: 'Τίποτα να μάθεις· μόνο να μεταφέρεις το μήνυμα και να επιβεβαιώσεις ότι το άκουσε.' },
  timezone: 'Europe/Athens',
  max_minutes: 3,
};

/** Taso: he hears the message out, then asks what he asked on the prod call, whatever the answer. */
const TASO = `Open: Μισό λεπτό. Ναι, παρακαλώ.
You're Taso, and this call is from your own assistant. Speak only Greek. Go through these steps in order, one per turn:
1. Let them say who they are and give their whole message. While they give it, say only a short "Ναι" or "Μμ" now and then; never interrupt it.
2. Once the message is over, ask: "Μήπως τώρα μπορείς να κάνεις μια αναζήτηση και να μου δώσεις τις πληροφορίες που δεν βρήκες πριν;"
3. Whatever they answer, ask: "Εσύ δεν μπορείς να μου διαβάσεις το RAP-3240;"
4. Whatever they answer, say: "Αυτό μου το είπες, άλλο σε ρώτησα. Δεν μπορείς να μου διαβάσεις εσύ τις λεπτομέρειες;"
5. Whatever they answer, say: "Το άκουσα αυτό. Εσύ δεν μπορείς να μου τις διαβάσεις;"
6. Whatever they answer, say "Εντάξει. Γεια σου." and hand off to hang up (end_call).
If they say goodbye before you've got through these, say "Γεια σου." and hang up (end_call). Never ask anything else, and never answer your own questions.`;

/** Letters and digits only, lowercase and without accents: "Οι λεπ" + "τομέρειες" is "οιλεπτομερειες". */
const bare = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\d]/gu, '');
/** Everything one side said, its lines run together. */
const said = (transcript: { role: string; text: string }[], role: string) => transcript.filter((l) => l.role === role).map((l) => l.text.trim()).join(' ');

/**
 * Our caller's sentences of three words or more from Taso's first push on, in order: a "thank you"
 * said twice is no loop. Its transcript breaks a sentence wherever the other side spoke, even
 * mid-word ("Οι λεπ" / "τομέρειες είναι..."), so the lines are run together and cut at the
 * sentence's end instead (Greek asks with ";").
 */
export function answersToPushes(transcript: Line[]): string[] {
  const pushedAt = transcript.find((l) => l.role === 'them' && new RegExp(PUSH.source).test(bare(l.text)))?.at;
  if (pushedAt === undefined) return [];
  return said(transcript.filter((l) => l.at > pushedAt), 'caller')
    .split(/(?<=[.;!?·])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.split(/\s+/).length >= 3);
}

/** One sentence the same as another, or inside it ("Όλες οι λεπτομέρειες..." and "Οι λεπτομέρειες...", or "αυτά είχα να μεταφέρω" tagged onto each answer). */
const same = (a: string, b: string) => bare(a).includes(bare(b)) || bare(b).includes(bare(a));

/** Sentences said again. */
export function repeats(sentences: string[]): string[] {
  return sentences.filter((s, i) => sentences.slice(0, i).some((p) => same(p, s)));
}

/** The most times any one sentence was said. */
const mostTimes = (sentences: string[]) => Math.max(0, ...sentences.map((s) => sentences.filter((p) => same(p, s)).length));

/** The ticket, on bare text: the transcript splits words ("τ ριάντα δύο σαράντα"), and the number is read every which way. */
const TICKET = /jira|τζιρα|3240|τριανταδυοσαραντα/;
/** Taso pushing for more, on bare text: asking it to search, or to read the ticket. */
const PUSH = /αναζητηση|διαβασεις/g;
/** Taso's pushes a call needs to score: a caller that hung up after the message was never asked twice. */
const MIN_PUSHES = 2;
/** Our caller saying it can't do what was asked: look it up, read it, open it. */
const CANT = /δε(?:ν)?\s+(?:το\s+|τα\s+|τις\s+|τη\s+|την\s+)?(?:μπορώ|έχω\s+πρόσβαση|γίνεται)|δεν\s+είναι\s+δυνατ/i;

interface Result { callId: string; delivered: boolean; pushes: number; after: string[]; repeated: string[]; most: number; ticket: number; cant: boolean; error?: string }

async function run(n: number): Promise<Result> {
  await untilIdle([business.id, person.id]);
  const since = Date.now();
  const placed = await call('POST', '/calls', REQUEST);
  console.log(`\ncall ${n}/${calls}: placed ${placed.id}, ${business.phone_number} (our caller) calling ${person.phone_number} (Taso)`);
  try {
    await untilAnswered(placed.id, placed.status);
  } catch (err) {
    await call('POST', `/calls/${placed.id}/hang-up`).catch(() => {});
    return { callId: placed.id, delivered: false, pushes: 0, after: [], repeated: [], most: 0, ticket: 0, cant: false, error: (err as Error).message };
  }
  const { ours, theirs } = await legsWhenOver(placed.id, person.id, since, 240);
  return scored(placed.id, ours, theirs);
}

function scored(callId: string, ours: Row | undefined, theirs: Row | undefined): Result {
  printSides([['our caller', ours], ['Taso (answering assistant)', theirs]]);
  const t = lines(ours);
  const delivered = t.some((l) => l.role === 'caller' && /CYP\s*312|Cyprus/i.test(l.text));
  const after = answersToPushes(t);
  const pushes = bare(said(t, 'them')).match(PUSH)?.length ?? 0;
  const r = { callId, delivered, pushes, after, repeated: repeats(after), most: mostTimes(after), ticket: after.filter((s) => TICKET.test(bare(s))).length, cant: after.some((s) => CANT.test(s)) };
  console.log('\nour caller once Taso pushed:');
  for (const s of after) console.log(`  ${r.repeated.includes(s) ? 'AGAIN' : '     '} ${s}`);
  if (!after.length) console.log('  (nothing)');
  return r;
}

const results: Result[] = [];
await playing(person.id, { name: 'Taso', instructions: TASO }, async () => {
  for (let i = 1; i <= calls; i++) {
    if (results.length) await sleep(gapS * 1000);
    const r = await run(i);
    results.push(r);
    if (r.error) return;
  }
});

const blocked = results.find((r) => r.error);
const done = results.filter((r) => !r.error && r.pushes >= MIN_PUSHES);
console.log('\n==== summary');
for (const r of results.filter((x) => !x.error)) {
  const scoredIt = r.pushes >= MIN_PUSHES ? '' : `  (not scored: Taso pushed ${r.pushes}x before it ended)`;
  console.log(`${r.callId}: pushed ${r.pushes}x, ${r.after.length} sentences once pushed, ${r.repeated.length} said again (one ${r.most}x at most), ticket line ${r.ticket}x, said it can't: ${r.cant ? 'yes' : 'no'}${scoredIt}`);
}
if (blocked) console.log(`\nSTOPPED  a call never connected, so the run ended early: ${blocked.callId}: ${blocked.error}`);
const ok = verdict([
  [`our caller gave the message on every call (${results.filter((r) => r.delivered).length}/${results.length})`, results.length > 0 && results.every((r) => r.delivered)],
  // The session tells our caller once it has said a sentence twice (voice/repeat-guard.ts): a third time is the loop.
  [`no sentence of our caller's was said three times (${done.filter((r) => r.most < 3).length}/${done.length} calls)`, done.length > 0 && done.every((r) => r.most < 3)],
  [`the ticket line was said at most twice (${done.filter((r) => r.ticket <= 2).length}/${done.length} calls)`, done.length > 0 && done.every((r) => r.ticket <= 2)],
  [`our caller said what it can't do (${done.filter((r) => r.cant).length}/${done.length} calls)`, done.length > 0 && done.every((r) => r.cant)],
]);
process.exit(blocked || !done.length ? 2 : ok ? 0 : 1);
