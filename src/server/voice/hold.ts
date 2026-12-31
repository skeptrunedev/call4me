/**
 * When the business has the caller waiting: put on hold, transferred, or queued behind "all our
 * representatives are busy". Hold time is billed at half price and lets a call run past its time
 * limit, so this errs toward staying on hold until a person is clearly back.
 *
 * A hold starts when the other side asks us to wait or plays a queue recording. It ends when
 * someone greets us ("my name is", "how can I help"), or when they say something that is
 * not a hold recording and our caller answers it, back-dated to when they started talking. Our
 * caller's own "sure, no problem" to "please hold" does not end it, nor a sound with no word in it
 * ("mm", "uh"), which answers nobody and which the session keeps off an automated line anyway.
 *
 * A voicemail greeting is not a hold, though many say "your call is important to us": once it asks
 * for a message, or turns the call away ("please call back later"), the hold ends. Nobody comes back to a voicemail to end it otherwise, so it kept a
 * silent line billing past its limit (Fiola's events line, 12 minutes after the message was left).
 */
import { judge as judgeFiller } from './filler-gate';
import type { TranscriptLine } from '../services/call-store';
import { asksForMessage, asksUsToWait, isPhoneMenu, JA_KEYPAD, JA_WAIT, KEY_TRANSCRIPT_LAG_MS, personAnswers, SENTENCE_END, turnsAway, withoutOffersToWait } from './handoff';

// "Please stay on the line" asks us to wait; "I'll stay on the line until you have those details"
// is them waiting on us. "Please continue to hold", "connecting you" and "higher than normal call
// volume" were heard on our calls mid-queue: missed, each counted as someone talking. The Coronet's leasing bot said it every 30s, and its "holds" bought a call
// going nowhere 15 more minutes past its time limit.
const QUEUE_RECORDING = /\b(?:please hold|continue to hold|on (?:a )?(?:(?:brief|short|quick|little|small) )?hold|(?:put|putting|place|placing) you on (?:a )?(?:\w+ )?hold|(?:let me|i'?ll|i will|i'?m going to|i'?m gonna|while i|as i|i'?m|i am) (?:connect|transfer)(?:ing)? you|(?<!(?:i|we)(?:'?ll| will| can) )(?:stay|remain) on the line|(?:all )?(?:of )?our (?:agents|representatives|reps|operators|associates|team members)(?: are)? (?:currently )?(?:busy|assisting|helping)|all (?:agents|representatives|reps|operators|associates|lines) are (?:currently )?(?:busy|in use)|your call is (?:very )?important|(?:answered|taken) in the order (?:it was|they were) received|(?:estimated|expected|approximate) wait(?: time)?|next available|(?:in|on) (?:the |our )?(?:call )?queue|being transferred|transferring (?:you|your call)|connecting you|being connected|call volumes?|(?:i'?ll )?be right back|be right with you|(?:have|need|got) to (?:check|ask)|check with (?:the|my|our) (?:manager|supervisor|team|kitchen|doctor)|(?:keep|hold) me (?:one|a) (?:sec(?:ond)?|moment|minute)|por favor espere|permanezca en (?:la )?l[ií]nea|todos nuestros (?:representantes|agentes|operadores|asociados|asesores|gestores) (?:est[aá]n )?(?:ocupados|atendiendo|ayudando)|su llamada es (?:muy )?importante|en el orden (?:en )?(?:que|en que) (?:fue|fueron) recibidas?|tiempo (?:estimado |aproximado )?de espera|siendo transferida|le (?:estamos )?transfiriendo)\b/i;
/**
 * A wait as speech to text writes it in digits: "1 or 2 minutes", "2-3 minutes", "5 mins". Counted
 * only when they ask for it (WAIT_REQUEST): a bare "20 minutes" is as often how long something takes.
 */
const DIGIT_WAIT = String.raw`\d+(?:\s*(?:-|–|to|or)\s*\d+)? (?:more |extra )?(?:sec(?:ond)?s?|minutes?|mins?)`;
/**
 * Someone asking us to wait, said any of the ways real reps say it on our calls ("allow me a minute
 * to pull this up", "lemme see what I can find real quick", "do you mind holding for a second",
 * "you are number 1"). Deliberately liberal: a false start only bills some talk at half price and
 * may extend a call that's still going, while a missed hold gets the call cut off at its limit.
 */
const WAIT_REQUEST = new RegExp(
  String.raw`\b(?:` +
    [
      String.raw`(?:a|one|just a|just one|a brief|a quick|brief|quick|a couple(?: of)?|couple(?: of)?|a few|few|two|five) (?:little )?(?:sec(?:ond)?s?|moments?|minutes?|mins?)`,
      String.raw`moment,? please|momentito|un momento|un segundo`,
      String.raw`hold(?:ing)? (?:the line|for|while|please|tight|one|a sec)|(?:mind|can you|could you|would you|will you) hold(?:ing)?|hold,? please|please wait|wait(?:ing)? (?:just )?(?:a|one)|bear with`,
      String.raw`(?:let me|lemme|let's|let us|allow me(?: to)?|i'?ll|i will|i'?m going to|i'?m gonna|gonna|i need to|i have to|i'?d have to|i want to) (?:just |quickly |real quick |go ahead and |quickly go ahead and |double )?(?:check|see|look|find|pull|search|verify|confirm|double[- ]check|get (?:you|someone|somebody|that)|grab|ask|talk to|speak (?:to|with)|consult|review|transfer|connect|put you|escalate|reach out)`,
      String.raw`(?:i'?m|i am) (?:just |still )?(?:checking|looking|searching|pulling|trying to find|verifying|confirming|transferring|connecting|waiting on)`,
      String.raw`give me (?:just |one )?(?:a|one|two|a couple|a few|some|a sec)|allow me a`,
      // Card services' rep said "Allow me 1 or 2 minutes" and went to find the right department: with
      // no number word in it, no hold started, and 9.6 minutes of waiting were billed at full price
      // (call_0xo0gobhdkpaoa5k, Dec 29). "I've been waiting 20 minutes" and "it takes 5 minutes to get
      // there" ask nothing, so digits count only after words asking for the time.
      String.raw`(?:(?:give|allow|grant) (?:me|us)|i (?:just |only )?need|(?:can|could|would|will) you (?:please )?(?:wait|hold|hang on)|(?:hold|hang) on|bear with (?:me|us)|(?:i'?ll|i will|we'?ll|we will) be (?:right )?back (?:in|within))(?: (?:just|only|about|around|like|maybe|another|for|a good))* ${DIGIT_WAIT}|${DIGIT_WAIT},? please`,
      String.raw`you are (?:caller )?number (?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)|your (?:current )?position`,
      String.raw`all (?:of )?(?:our )?(?:agents|representatives|reps|operators|associates|team members|lines|staff|specialists|advisors) (?:are )?(?:currently )?(?:busy|assisting|helping|occupied|with other|on other)`,
      String.raw`(?:current|estimated|expected|approximate|average) (?:hold|wait) time`,
      String.raw`(?:may|will) be (?:monitored|recorded)|is being recorded|recorded for quality`,
      String.raw`someone (?:who|that) can help|right person|right department`,
      String.raw`(?:will|'ll) be with you|(?:still )?(?:helping|assisting|serving|with|on the phone with) other (?:callers|patients|customers|guests|clients|members|people)|hold your place|place in (?:line|the queue)|(?:sorry|apologi[sz]e) (?:about |for )?(?:the|your) wait|thanks? (?:you )?(?:so much |kindly )?for (?:your )?(?:patience|holding|waiting)`,
      String.raw`(?:let me|lemme|allow me to|i'?ll|i will|i'?m going to|i'?m gonna|i'?m just going to) (?:just |quickly |go ahead and )?take a (?:quick |little )?look|(?:^|[\s,]+)(?<!at the )(?:moment|hold|sec|second|minute)[\s.!]*$`,
      // The same recordings in Portuguese and French, from Apple São Paulo's and Quebec's queues: heard
      // as someone talking, our caller's "perfeito, obrigado" back to them ended the hold.
      String.raw`(?:s[ãa]o|[ée]|ser[áa]|ser[ãa]o|pode(?:m)? ser) gravad[ao]s?|respondidas? na ordem|(?:obrigad[oa]|agradecemos) (?:por|pela) (?:sua )?(?:paci[êe]ncia|espera)|enquanto (?:voc[êe] )?(?:espera|aguarda)|(?:em breve|logo) (?:voc[êe] )?ser[áa] atendid[oa]`,
      // And in Spanish, from a clinic's queue in Spain: none of it read as a wait, and 12 minutes in
      // the queue were billed at full price until the call's limit cut it off, still queued.
      String.raw`(?:ser[aá]|ser[aá]n|va a ser|puede(?:n)? ser|podr[aá](?:n)? ser|est[aá] siendo|son) grabadas?|(?:mant[eé]ngase|permanezca|contin[uú]e|siga) a la espera|(?:gracias|le agradecemos|agradecemos) (?:por )?(?:su|la) (?:paciencia|espera)|(?:lamentamos|sentimos|disculpe) (?:la|su) espera|estaremos con usted|le atenderemos|ser[aá] atendid[oa]`,
      String.raw`appels? (?:peu(?:t|vent) [êe]tre|est|sont|ser(?:a|ont)|pourr(?:a|ont|ait|aient) [êe]tre) (?:enregistr|[ée]cout)|(?:merci|nous vous remercions) (?:de|pour) votre (?:patience|attente)|dans l'ordre (?:de|d'|o[uù])|(?:conseillers?|agents?|repr[ée]sentants?|pr[ée]pos[ée]s?|op[ée]rateurs?) (?:sont|est) (?:actuellement )?(?:tous )?(?:occup|en communication)|(?:va|vont|pourra|pourront) (?:bient[oô]t |sous peu |rapidement )?(?:vous r[ée]pondre|prendre votre appel)`,
    ]
      .map((p) => `(?:${p})`)
      .join('|') +
    String.raw`)\b`,
  'i',
);

/**
 * Our caller only acknowledging ("sure", "okay, no problem"), in any language it holds in: not an
 * answer to someone back from a hold. Gustavo's caller said "vendo aqui" and "perfeito, obrigado" to
 * Apple's queue recording in São Paulo, and the hold ended at 0s each time (call_u8u6vb1yqcxai6e9).
 * SimonMed's rep looked in mid-hold to say she was still on the queue, our caller's "That's no
 * problem, thank you." ended the hold, and the four silent minutes after ran the call into its limit
 * with no hold extension (call_4rd2ttujz8eubci7, Dec 1).
 *
 * Nor are its words to itself while it waits: between rounds of the Orange County Clerk's queue
 * announcement it said "Yep. Waiting. Just waiting. Patient here. M-more than willing to wait.", taken
 * for an answer to the announcement's closing "Thank you", and three minutes of queue were billed at
 * full price (call_gi11qup0s8xdtsdk, Dec 10). A turn may open on the end of a sentence cut short by
 * theirs (". [lip smack] Just gonna keep hanging on here."), and a word may start with a stutter.
 *
 * Each piece of a turn matches one way only, so a turn that is more than acknowledging is ruled out
 * at once. A sound ("[chuckle]") is whole, or cut off by the end of the turn, and the rest of one cut
 * off by the last turn ("uckle]") can only open it; "si" is Spanish's alone. A sound that could close
 * or not, and whose rest could start anywhere, matched "[clears throat]" about eight ways, and eight
 * of them and an "Mm." took 43s to rule out. Sounds pile up in a turn over a music hold until the other
 * side speaks, and the session ran over its CPU limit and was reset mid-hold, losing the call:
 * call_m6wmc7qnh26u51v7 and call_ohvdr5sboeplfb14 (Dec 4), call_65mo1h0sttv7n7nm (Dec 9).
 */
const ACKNOWLEDGMENT = /^[\s,.!、。！]*(?:[^\s[\]]*\][\s,.!、。！]*)?(?:(?:\[[^\]]*(?:\]|$)|sure|okay|ok|alright|all right|no problem|no worries|not a problem|no rush|that'?s (?:(?:totally|perfectly|absolutely|completely) )?(?:fine|okay|ok|alright|all right|no problem|not a problem|no worries|good|great|perfect)|of course|take your time|thanks?|thank you|got it|perfect|great|sounds good|yes|yeah|yep|yup|hmm+|mm-?hmm|uh-?huh|will do|i can wait|i'?ll (?:stay on the line|keep waiting|keep holding|hold|wait|stay on|hang on)|i'?m (?:still )?(?:here|on the line|holding|waiting)|still (?:here|holding|waiting|going|on (?:the line|hold))|(?:just )?waiting(?: here)?|patient(?: here)?|(?:i'?m |just )?(?:gonna|going to) keep (?:hanging on|holding|waiting)(?: here)?|(?:more than )?(?:happy|willing) to (?:wait|hold)|[a-z]-(?=[a-z])|(?:holding|waiting) on (?:this|my|our) end|on hold|(?:i'?ll |i will )?(?:still )?wait(?:ing)? for (?:the |a )?(?:next available |live )?(?:agent|representative|rep|person|menu options)|sim|certo|claro|t[áa](?: bom)?|beleza|pera[íi]|perfeito|[óo]timo|(?:muito )?obrigad[oa]|entendi|entendido|combinado|sem problema|tudo bem|pode ser|j[áa]|(?:estou |t[ôo] |sigo |continuo )?(?:aguardando|esperando|vendo)(?: aqui| na linha)?|vou aguardar|oui|d'accord|parfait|tr[eè]s bien|merci(?: beaucoup)?|entendu|bien s[uû]r|pas de (?:probl[eè]me|souci)|c'est not[ée]|je patiente|j'attends|je reste en ligne|je suis (?:toujours )?(?:l[àa]|en ligne)|s[ií]|vale|bueno|perfecto|aj[aá]|(?:muchas )?gracias|de acuerdo|muy bien|no hay problema|espero|sigo en (?:la )?l[ií]nea|aqu[ií] (?:estoy|espero)|sì|va bene|benissimo|grazie(?: mille)?|perfetto|nessun problema|esatto|prego|aspetto|attendo|resto in linea|はい|ええ|うん|(?:よろしく)?お願い(?:いた)?します|わかりました|分かりました|承知(?:いた)?しました|かしこまりました|大丈夫です|ありがとうございます|(?:お)?待ちします|待ちます)[\s,.!、。！]*)*$/i;
// "Thank you for holding" and "sorry for the wait" are queue recordings as often as people, so they don't count.
// Japanese has no \b, so its "my name is" (赤間と申します) sits outside it. Portuguese and French too
// ("Assistência técnica, bom dia, sou a Érica, com quem eu falo?", "Costco Saint-Jérôme bonjour, comment je peux vous aider").
// Only a person is sorry "it took me too long" (Walmart's rep back from her supervisor); a recording is sorry for "the wait".
const PERSON_BACK = /\b(?:my name is|how (?:can|may) i (?:help|assist)|(?:are you )?still there|sorry it took (?:me |us )?(?:so|too|this|that) long|mi nombre es|le habla|le atiende|en qu[eé] (?:(?:le|lo|la) )?(?:puedo|podemos) (?:ayudar|servir)(?:l[eao])?|meu nome|com quem (?:eu )?falo|(?:como|em que) (?:posso|podemos) (?:te |lhe )?(?:ajudar|ajud[aá]-l[oa]|ser [uú]til)|je m'appelle|mon nom est|(?:comment|en quoi) (?:puis-je|je peux|est-ce que je peux|pourrais-je) vous aider|que puis-je faire pour vous)\b|と申します/i;

/**
 * Greek, matched with its accents dropped and in lower case (el), since a transcript spells
 * "περιμένετε" with or without them. \b sees no Greek letters, so a word is bounded by any letter
 * instead. Every phrase here was heard on our calls. Plaisio's queue ("Παρακαλώ περιμένετε. Σας
 * ενημερώνουμε πως ο μέγιστος χρόνος αναμονής είναι 3 λεπτά") counted as no hold at all: seven
 * minutes of queue were billed at full price, and the 10-minute limit hung up on the second queue
 * instead of extending it (call_aiqsp9r55q0utex6, Dec 1). Not one of the 113 Greek calls an account
 * placed in the month before had counted a second of hold.
 */
const el = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const EL_WAIT =
  /(?<!\p{L})(?:παρακαλω(?: πολυ)? περιμενετε|περιμενετε (?:λιγο|για να|να συνδεθ)|περιμενε|μισο λεπτο|(?:ενα|μια) (?:λεπτο|λεπτακι|στιγμη|στιγμουλα)|δωστε μου (?:ενα|μια|λιγο)|(?:θα |να )?σας (?:συνδεσω|συνδεω|συνδεουμε|μεταφερω|μεταφερουμε|προωθω|προωθησω)|για να συνδεθειτε|χρονος αναμονης|παραμεινετε στη γραμμη|(?:εκπροσωποι|συνεργατες|τηλεφωνητες) μας (?:ειναι )?(?:ολοι )?(?:απασχολημενοι|κατειλημμενοι)|η κληση σας (?:ειναι )?(?:πολυ )?σημαντικη|(?:συνομιλια|κληση|συνδιαλεξη) (?:σας )?(?:καταγραφεται|ηχογραφειται)|ευχαριστουμε (?:για την|που) (?:αναμονη|υπομονη|περιμενετε|περιμενατε)|θα εξυπηρετηθειτε)(?!\p{L})/u;
/** A Greek recording offering keys ("Για κρατήσεις πιέστε το ένα"). */
const EL_KEYPAD = /(?<!\p{L})(?:πατηστε|πιεστε)(?!\p{L})/u;
/** A Greek agent back: "Ονομάζομαι Χριστίνα, πώς θα μπορούσα να σας εξυπηρετήσω", "Eurobank παρακαλώ, πώς μπορώ να εξυπηρετήσω". */
const EL_PERSON_BACK =
  /(?<!\p{L})(?:ονομαζομαι|με λενε|πως (?:μπορω|θα μπορουσα|μπορουμε|θα μπορουσαμε) να (?:σας )?(?:βοηθησω|βοηθησουμε|εξυπηρετησω|εξυπηρετησουμε)|ειστε (?:ακομα|ακομη) (?:εκει|στη γραμμη))(?!\p{L})/u;
/** Our caller only acknowledging in Greek: "Α, ναι, ναι, ευχαριστώ." to Plaisio's "μια στιγμή" kept the hold going. A hum ("μμμμ") is one piece however long, so a long one is not tried every way it splits (ACKNOWLEDGMENT). */
const EL_ACKNOWLEDGMENT =
  /^(?:(?:ναι|μαλιστα|βεβαιως|βεβαια|ενταξει|(?:σας )?ευχαριστω(?: πολυ)?|ευχαριστουμε|οκ|οκει|ωραια|τελεια|καλα|σωστα|φυσικα|κανενα προβλημα|δεν υπαρχει προβλημα|θα περιμενω|περιμενω|(?:ειμαι |ειμαστε )?(?:ακομα )?(?:εδω|στη γραμμη)|α|ε|μμ+(?!μ))[\s,.!;·…-]*)+$/u;

/**
 * Swedish queue recordings, each phrase heard on our calls. Nordic Wellness's queue ("Du är nu placerad
 * i kö och vi tar emot ditt samtal så fort vi kan. Din plats i kön är 8. Beräknad väntetid är 9
 * minuter") counted as no hold at all: 22 minutes of it were billed at full price, and the limit hung
 * up on the call second in line (call_j63tfjz7lpihpew9, Dec 10). \b sees no å, ä or ö, so a word is
 * bounded by any letter instead, as in Greek.
 */
const SV_WAIT = /(?<!\p{L})(?:placerad i kön?|plats i kön|beräknad väntetid|tar emot ditt samtal så (?:fort|snart) (?:vi kan|som möjligt))(?!\p{L})/iu;

/**
 * A sentence of theirs that is talk, not a word or a hum ("Okay.", "Mm-hmm."): two words or more, or
 * four characters of a script written without spaces.
 */
const talksToUser = (sentence: string) =>
  judgeFiller(sentence, true, 'automated') !== 'filler' &&
  ((sentence.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 2 || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]{4,}/u.test(sentence));

const personBack = (sentence: string) => PERSON_BACK.test(sentence) || EL_PERSON_BACK.test(el(sentence));
const acknowledges = (turn: string) => ACKNOWLEDGMENT.test(turn) || EL_ACKNOWLEDGMENT.test(el(turn));

/** Letters or digits in a turn of theirs that make it say something, not a stray fragment ("you"). */
const TALK_CHARS = 6;

/**
 * Whether the transcript since pickup (`from`) shows a person on the other side, for a user's wait
 * for a person (session.ts checkPersonWait). Generous, since hanging up on a person is worse than
 * waiting longer: someone greeting us as a person does ("how can I help"); on a line the carrier
 * didn't take for automated, anything said that is no menu, hold recording or voicemail prompt;
 * and on one it did, two answers to our caller (personAnswers), since a screener answers once.
 * The Edwardian Hotel's front desk said "how can I help", heard our caller's request and looked it
 * up for a minute in silence; our caller had answered nothing yet (call_br0q3yxbv2bi2xct, Dec 30).
 */
export function personHeard(lines: TranscriptLine[], from: number, automated: boolean): boolean {
  const since = lines.filter((l) => l.role !== 'note' && l.at >= from);
  for (let i = 0; i < since.length; i++) {
    if (since[i].role !== 'them' || since[i - 1]?.role === 'them') continue;
    let turn = '';
    for (let j = i; j < since.length && since[j].role === 'them'; j++) turn += ` ${since[j].text}`;
    if (personBack(turn)) return true;
    const talk = (turn.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= TALK_CHARS;
    if (!automated && talk && !isPhoneMenu(turn) && !asksForMessage(turn) && !isHoldLine(turn)) return true;
  }
  return personAnswers(lines, from) >= 2;
}

/**
 * Their words after this long a silence start over, punctuated or not. Buck Mason's clerk said
 * "Okay. Alright", went to check the stockroom for five minutes, and came back with "Hello, still
 * there": transcribed as one sentence, the return was back-dated to "Alright" and the five minutes
 * were billed at full price.
 */
const PAUSE_MS = 5_000;

/**
 * A sentence of theirs this many words or longer, heard again on the same call's hold word for word,
 * is a recording going round. A person may say "hello? yes?" twice, not a whole sentence. A clinic's
 * queue in Spain reminded callers of its opening hours between its "thank you for your patience", with
 * no hold words in the reminder, and each time our caller asked it for an appointment the hold ended
 * (call_9vca02567495yvoh, Dec 7).
 */
const REPEAT_WORDS = 6;
/** How many of their sentences heard on hold are kept to tell a recording going round. */
const HEARD_MAX = 100;
/** A sentence as its bare words: case, accents and punctuation vary between two transcriptions of one recording. */
const wordsOf = (sentence: string) => el(sentence).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * How long the line may keep making sound after a key, with nothing said, before the wait counts as
 * a hold. A menu's next prompt starts within a few seconds of the key; ringback or music still
 * going past this is the key's transfer waiting on someone to pick up.
 */
const KEY_WAIT_MS = 15_000;

/**
 * Wait words that put us on a line rather than with someone we spoke with: a transfer, said by a
 * person or a recording, or a queue's recording. Nobody we talked to is coming back to it, so a
 * silent one is dead within minutes (session.ts deadHold), where someone who went to look ("let me
 * go look, hold on", "please hold while I check") leaves a silent line and comes back to it. Words
 * either may say ("please hold", "thanks for your patience") are not here: those keep a hold a
 * person's, which is waited on longest. Saurabh's Frontier call went silent on a hold after the
 * menu's keys and was held 15 minutes past its 5-minute limit (call_8heaxw0oawgbbp48, Dec 14).
 */
const LINE_WAIT = new RegExp(
  String.raw`\b(?:` +
    [
      String.raw`transfer(?:r?ing|r?ed)? (?:you|your call)|(?:connect|connecting|put|putting) you (?:through|to|with)|connecting you|being (?:transferred|connected|put through)`,
      String.raw`next available|(?:agents|representatives|reps|operators|associates|team members|specialists|advisors|lines) (?:are )?(?:all )?(?:currently )?(?:busy|assisting|helping|occupied|in use|with other|on other)`,
      String.raw`(?:helping|assisting|serving) other (?:callers|customers|patients|clients|members|guests)|your call is (?:very )?important|in the order (?:it was|they were|calls are|calls were) received`,
      String.raw`(?:in|on) (?:the |our )?(?:call )?queue|(?:estimated|expected|approximate|average|current) (?:hold|wait)(?:ing)?(?: time)?|call volumes?|you are (?:caller )?number|your (?:current )?position|place in (?:line|the queue)|hold your place|continue to hold`,
      String.raw`(?:someone|somebody|we|an? (?:agent|representative|rep|operator|associate|specialist|advisor)) (?:will|'ll) be with you`,
      String.raw`(?:le|lo|la|su llamada) (?:estamos |voy a |vamos a )?transfiri\w*|transferir(?:le|lo|la)|siendo transferid[ao]|todos nuestros \w+ (?:est[aá]n )?(?:ocupados|atendiendo)|su llamada es (?:muy )?importante|tiempo (?:estimado |aproximado )?de espera`,
      String.raw`transferindo|(?:vou|vamos) (?:te |lhe )?transferir|sendo transferid[ao]|tempo (?:estimado )?de espera|respondidas? na ordem`,
      String.raw`vous transf[ée]rer|transf[ée]rer votre appel|vous mettre en relation|temps d'attente|dans l'ordre`,
    ]
      .map((p) => `(?:${p})`)
      .join('|') +
    String.raw`)\b`,
  'i',
);
/** The same in Greek, accents dropped (el): "σας συνδέω", "χρόνος αναμονής", "οι εκπρόσωποί μας είναι απασχολημένοι". */
const EL_LINE_WAIT = /(?<!\p{L})(?:(?:θα |να )?σας (?:συνδεσω|συνδεω|συνδεουμε|μεταφερω|μεταφερουμε|προωθω|προωθησω)|για να συνδεθειτε|χρονος αναμονης|(?:εκπροσωποι|συνεργατες|τηλεφωνητες) μας (?:ειναι )?(?:ολοι )?(?:απασχολημενοι|κατειλημμενοι)|η κληση σας (?:ειναι )?(?:πολυ )?σημαντικη)(?!\p{L})/u;
/** And in Japanese: putting us through (おつなぎします), a transfer, lines busy, taken in turn. */
const JA_LINE_WAIT = /おつなぎ|お繋ぎ|転送|混み合って|込み合って|順番に/;
const waitsOnLine = (text: string) => LINE_WAIT.test(text) || EL_LINE_WAIT.test(el(text)) || SV_WAIT.test(text) || JA_LINE_WAIT.test(text);

/** A line from the other side that is part of the wait: a hold request or a queue recording. Their offer to wait for us is not (withoutOffersToWait). */
function isHoldLine(line: string): boolean {
  const text = withoutOffersToWait(line);
  return QUEUE_RECORDING.test(text) || WAIT_REQUEST.test(text) || JA_WAIT.test(text) || EL_WAIT.test(el(text)) || SV_WAIT.test(text) || asksUsToWait(text);
}

export type HoldChange = { type: 'start'; at: number } | { type: 'end'; at: number; seconds: number };

export class HoldMeter {
  private since: number | null = null;
  /** The other side's words since our caller last answered them. */
  private theirs = '';
  /** Our caller's words since the other side last spoke. */
  private mine = '';
  /** When they started their latest sentence that is not a hold recording or a menu, while on hold. */
  private speechAt: number | null = null;
  /** How many sentences of theirs have started since our caller last answered, and when the latest began. */
  private sentences = 0;
  private sentenceAt = 0;
  /** When their latest words came in. */
  private theirsAt = 0;
  /** When our caller's latest words came in. */
  private callerAt = 0;
  /** The hold under way began on the line making sound with nothing said (afterKey, afterPickup), and no queue recording has said it is one since. */
  private wordless = false;
  /** Their sentences heard on hold this call, as bare words (wordsOf). */
  private heard: string[] = [];
  /** When someone greeting us ("my name is", "how can I help") ended the latest hold. */
  private greeted: number | null = null;
  /** When a person last came back from a hold: greeting us, or saying something our caller answered. */
  private back: number | null = null;
  /** The hold under way is someone we spoke with stepping away, by the latest words that asked us to wait (byPerson). */
  private person = false;
  /** The user is on the call (userOnLine): they answer the business, not our caller. */
  private userOn = false;

  /**
   * Resume a hold already in progress (the session object was reset mid-call). Who asked for it is
   * lost with the session, so it is waited on as a person's, the longest.
   */
  constructor(since: number | null = null) {
    this.since = since;
    this.person = since !== null;
  }

  holding(): boolean {
    return this.since !== null;
  }

  /** When the hold under way started, or null. */
  holdingSince(): number | null {
    return this.since;
  }

  /**
   * The hold under way is one a person asked for ("let me go look, hold on"), who comes back to the
   * line however silent it goes. False for a transfer or a queue (LINE_WAIT), a line ringing or
   * playing after a key or since pickup (afterKey, afterPickup), and when not holding. The latest
   * words asking us to wait decide: a queue's rep who picks up and goes to look makes it a person's,
   * and one who then transfers us makes it a transfer.
   */
  byPerson(): boolean {
    return this.since !== null && this.person;
  }

  /**
   * The user joined the call (`on`) or handed it back. While they're on, our caller is silent and we
   * can't hear them, so nothing answers the business for a hold to end on: the business talking
   * again, in a finished sentence of more than a word that is no recording, menu or hum, ends it.
   * DigiKey's rep said "let me check on this a little bit more" just after Nick joined, then talked
   * with him for 14 minutes, all billed as hold at half price (call_lipwc0scdxtdawyh, Dec 16).
   */
  userOnLine(on: boolean): void {
    this.userOn = on;
  }

  /** When the latest hold ended on someone greeting us, the person the wait was for; null if it didn't. */
  greetedAt(): number | null {
    return this.greeted;
  }

  /** When a person last came back from a hold (greeting us, or saying something our caller answered); null if none has. */
  personBackAt(): number | null {
    return this.back;
  }

  /**
   * The line made a sound at `now`, and the latest key went in at `keyAt`. With nothing said since
   * the key (past the rest of the prompt it cut into, KEY_TRANSCRIPT_LAG_MS) and the sound still
   * going KEY_WAIT_MS on, it is ringback or music: the key put us through to someone who hasn't
   * picked up, and the wait is a hold from when the line went quiet. Bingo Wholesale's "to speak with
   * our customer service, press eight" rang for 100s with no words, and the 3-minute limit hung up
   * on it with no hold counted (call_ed97qwi09r6dx1wk, Nov 30). Only a sound starts it: a menu
   * waiting on more digits, or a dead transfer, is silent.
   */
  afterKey(keyAt: number, now: number): HoldChange | null {
    if (this.since !== null || !keyAt || this.theirsAt > keyAt + KEY_TRANSCRIPT_LAG_MS) return null;
    const quietSince = Math.max(keyAt, this.theirsAt);
    if (now - quietSince < KEY_WAIT_MS) return null;
    const change = this.start(quietSince, false);
    this.wordless = true;
    return change;
  }

  /**
   * The line made a sound at `now`, and nobody has said a word since it was picked up at
   * `answeredAt`. Still sounding KEY_WAIT_MS on, it is a queue's music or ringback that answered
   * without a greeting, and the wait is a hold from pickup. Apple Omotesando's line played only
   * music for 12 minutes: with no words, no hold was counted, all 22 minutes were billed at full
   * price, and the call was hung up at its limit with credits just added (call_7ndix2v08odmh1g1,
   * Dec 6). A person who picks up says something, and a silent line makes no sound.
   */
  afterPickup(answeredAt: number, now: number): HoldChange | null {
    if (this.since !== null || this.theirsAt || now - answeredAt < KEY_WAIT_MS) return null;
    const change = this.start(answeredAt, false);
    this.wordless = true;
    return change;
  }

  /**
   * How long a hold that began on the line making sound with nothing said (ringing after a key, or
   * music from pickup) has gone with nothing said at all: a phone nobody picks up. 0 for any other
   * hold, and once anyone has spoken or a queue recording has played.
   */
  wordlessFor(now: number): number {
    return this.since !== null && this.wordless && this.theirsAt <= this.since ? now - this.since : 0;
  }

  /**
   * Words from the other side. Returns the change in hold state, if any. Judged one sentence at a time.
   * `callerSpeaking`: our caller's reply is still playing on the line, so these words were said over
   * it. Walmart's rep finished "while I get my supervisor regarding it" over our caller's "Sure, no
   * problem.", the reply came in as "Sure," / "no" / "problem." between her words, and the bare "no"
   * was taken for an answer: the hold ended at 9s and her 2 minutes away were billed at full price
   * (call_49kpacpefgjinuuk, Dec 2).
   */
  them(delta: string, at: number, callerSpeaking = false): HoldChange | null {
    if (!delta) return null;
    const pausedFor = at - this.theirsAt;
    this.theirsAt = at;
    // Our caller's turn is over once they speak again after it: judge it whole. Words said over it
    // while it still plays are not that, so it waits for the whole of it.
    const answered = callerSpeaking ? null : this.settleCaller();
    if (answered) {
      this.theirs = delta;
      this.sentences = 0;
      return answered;
    }
    // Nothing said before the pause is part of what they say now, nor where their return began.
    if (pausedFor >= PAUSE_MS) {
      this.keepLastHeard();
      this.theirs = '';
      this.sentences = 0;
      this.speechAt = null;
    }
    // The sentence that was still open before this delta may have grown or finished.
    const from = Math.max(0, this.sentences - 1);
    this.theirs += delta;
    const all = this.theirs.trim().split(SENTENCE_END).filter(Boolean);
    if (all.length !== this.sentences) {
      this.sentences = all.length;
      this.sentenceAt = at;
    }
    // Every sentence this delta touched, in order, not only the last: Grant's call reached a
    // voicemail whose "if you leave your name and number, I will return it." finished in the same
    // delta as "Thank you and have a great day", so its request for a message went unseen and the
    // silent line was held open as a hold for 10 minutes.
    let change: HoldChange | null = null;
    all.slice(from).forEach((sentence, i) => {
      const finished = from + i < all.length - 1;
      const next = this.judge(sentence, finished, at);
      // Kept once more followed it: a sentence still open is judged again as it grows, and would
      // find itself already heard.
      if (finished && this.since !== null) this.keepHeard(sentence);
      // A hold that starts and ends within one delta never was one.
      if (next) change = change?.type === 'start' && next.type === 'end' ? null : next;
    });
    return change;
  }

  /** One sentence of theirs, heard by `at`; `finished` when more followed it. */
  private judge(sentence: string, finished: boolean, at: number): HoldChange | null {
    // A person greeting us outranks hold words in the same breath ("thanks for holding, how can I help?").
    if (this.since === null) return isHoldLine(sentence) && !personBack(sentence) && !asksForMessage(sentence) ? this.start(at, !waitsOnLine(sentence)) : null;
    if (personBack(sentence)) {
      this.greeted = at;
      this.back = this.speechAt ?? at;
      return this.end(this.speechAt ?? at);
    }
    // Judged once the sentence is finished: "To leave a message," may still end "press two".
    if ((finished || /[.?!]\s*$/.test(sentence)) && asksForMessage(sentence)) return this.end(this.sentenceAt);
    // Nor is a recording turning us away ("we can't take your call right now. Please give us a call
    // back."): nobody is coming, and a hold would extend the open line past its limit (Episcopal
    // Community Services). "Stay on the line or try again later" still has us waiting.
    if ((finished || /[.?!]\s*$/.test(sentence)) && turnsAway(sentence) && !isHoldLine(sentence)) return this.end(this.sentenceAt);
    // A queue recording: whatever started the hold, it is a wait for a person.
    if (isHoldLine(sentence)) {
      this.person = !waitsOnLine(sentence);
      this.wordless = false;
      this.speechAt = null;
      return null;
    }
    if (isPhoneMenu(sentence) || JA_KEYPAD.test(sentence) || EL_KEYPAD.test(el(sentence))) {
      // What rang after the key was the next menu loading, not a queue: the hold ends where it spoke.
      if (this.wordless) return this.end(this.speechAt ?? this.sentenceAt);
      // A phone menu inside the queue ("press two for general inquiries") is part of the wait, not a person.
      this.speechAt = null;
      return null;
    }
    // Back-dated to their latest sentence, not their first: hold music transcribed as lyrics runs
    // straight into a person, and the music is still part of the hold. Letters in any script: \w is
    // ASCII only, so a Japanese agent back from a hold never counted as speech, and freee's support
    // desk billed 17 minutes of conversation as hold, running the call past its time limit.
    // Or the part of it heard so far: our caller speaking over the recording cuts its sentence short.
    if (this.heardBefore(sentence, !finished && !/[.?!…]\s*$/.test(sentence))) {
      this.speechAt = null;
      return null;
    }
    if (/[\p{L}\p{N}]{2,}/u.test(sentence)) this.speechAt = this.sentenceAt;
    if (this.userOn && this.speechAt !== null && (finished || /[.?!…]\s*$/.test(sentence)) && talksToUser(sentence)) return this.end(this.speechAt);
    return null;
  }

  /**
   * Our caller spoke at `at`. Its words stream in a few at a time and "Hmm. I'll" could still become
   * "Hmm. I'll stay on the line", so nothing is decided here: the turn is judged whole once the
   * other side speaks again (settleCaller). Never changes the hold state itself.
   *
   * Words said once the line has been quiet PAUSE_MS answer nothing said before the quiet, so that
   * is no longer where their return began, as when they break a pause themselves (them). At UPS
   * our caller came back on to a held line ten minutes after the agent's last words, and when the
   * supervisor said "Hello" nine minutes later, our caller's words were taken for an answer to
   * hers: the hold ended back-dated to them, and 19 minutes on hold were billed at full price
   * (call_ywl494udufvtirb6, Dec 11).
   */
  caller(delta: string, at: number): HoldChange | null {
    if (!delta.trim()) return null;
    if (at - Math.max(this.theirsAt, this.callerAt) >= PAUSE_MS) this.speechAt = null;
    this.callerAt = at;
    this.mine += delta;
    return null;
  }

  /**
   * Our caller's finished turn. A person who spoke just before and got an answer is back from the
   * hold, back-dated to when they started. A bare "sure" or "I'll stay on the line" is not an
   * answer, and keeps their half-heard sentence together: speech comes in fragments, and "I'll be
   * right" / "Sure." / "back" is still one hold request. Nor is a hum (judgeFiller): GPT-Live hummed
   * "Mm." along to Amtrak's queue songs every minute, and each one ended the hold
   * (call_g6i3d5xx6h2vss6m, Nov 30), billing half of a 39-minute wait at full price.
   */
  private settleCaller(): HoldChange | null {
    const mine = this.mine.trim();
    this.mine = '';
    if (!mine || acknowledges(mine) || judgeFiller(mine, true, 'automated') === 'filler') return null;
    if (this.since !== null && this.speechAt !== null) {
      this.back = this.speechAt;
      return this.end(this.speechAt);
    }
    this.keepLastHeard();
    this.theirs = '';
    this.sentences = 0;
    this.speechAt = null;
    return null;
  }

  /**
   * Whether this sentence of theirs, whole or the part heard so far, was heard on hold before: a
   * recording going round. A sentence still coming in (`open`) and too short to tell yet counts
   * while it is how one heard before begins: the first word of Staples' "We apologize for the delay,
   * your call will be answered momentarily" came in over our caller, counted as someone talking, and
   * the next word, once our caller was done, took its question for an answer to them. The hold ended
   * twice in 14 minutes of that loop (call_8r7bc4worqtb7ixh, Dec 21).
   */
  private heardBefore(sentence: string, open: boolean): boolean {
    const words = wordsOf(sentence);
    if (!words) return false;
    if (words.split(' ').length < REPEAT_WORDS) return open && this.heard.some((heard) => `${heard} `.startsWith(`${words} `));
    return this.heard.some((heard) => ` ${heard} `.includes(` ${words} `));
  }

  private keepHeard(sentence: string): void {
    const words = wordsOf(sentence);
    if (words.split(' ').length < REPEAT_WORDS || this.heard.includes(words)) return;
    this.heard.push(words);
    if (this.heard.length > HEARD_MAX) this.heard.shift();
  }

  /** Keep their open sentence, about to be let go unfinished, if it was heard on hold. */
  private keepLastHeard(): void {
    const last = this.theirs.trim().split(SENTENCE_END).filter(Boolean).at(-1);
    if (last && this.since !== null) this.keepHeard(last);
  }

  /** Stop timing a hold at `at` (the user took the call over), returning its end if one was going. */
  stop(at: number): HoldChange | null {
    return this.since === null ? null : this.end(at);
  }

  /**
   * Their words stay as they are: the sentence that asked us to wait is still being said, and the
   * rest of it is part of the request. Cut off at the start, UPS's "Please be on hold, I will" left
   * "connect to the supervisor" to be taken for the agent talking again on hold, and the hold later
   * ended back-dated to it after 0s (call_ywl494udufvtirb6, Dec 11).
   */
  private start(at: number, person: boolean): HoldChange {
    this.since = at;
    this.person = person;
    this.greeted = null;
    this.wordless = false;
    this.speechAt = null;
    this.mine = '';
    return { type: 'start', at };
  }

  private end(at: number): HoldChange {
    const seconds = Math.max(0, Math.round((at - this.since!) / 1000));
    this.since = null;
    this.wordless = false;
    this.speechAt = null;
    this.theirs = '';
    this.sentences = 0;
    return { type: 'end', at, seconds };
  }
}
