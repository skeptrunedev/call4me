import type { TranscriptLine } from '../services/call-store';
import { voicemailMessage } from './prompt';

/**
 * GPT-Live decides on its own when to hand work to the back office, and sometimes it says the
 * hand-off out loud ("2.", "let me check on that real quick", "bye!") without ever delegating:
 * no delegation event, no error, nothing runs. A phone menu only hears the keypad, so a spoken
 * "2" loops the menu forever. The session watches the transcript for these moments and starts
 * the back office itself (response.item.create + response.create) when no hand-off follows.
 */

const KEY = String.raw`(?:\d+|one|two|three|four|five|six|seven|eight|nine|zero|pound|star|hash|asterisk|[*#])`;
const KEY_ES = String.raw`(?:\d+|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|asterisco|estrella|numeral|almohadilla|[*#])`;
const KEY_PT = String.raw`(?:\d+|zero|um|uma|dois|duas|tr[êe]s|quatro|cinco|seis|sete|oito|nove|asterisco|estrela|cerquilha|jogo da velha|sustenido|[*#])`;
// A lone digit only: "wählen Sie 089 1234567" reads out a phone number.
const KEY_IT = String.raw`(?:\d(?![\d ]*\d)|zero|uno|due|tre|quattro|cinque|sei|sette|otto|nove|asterisco|cancelletto|[*#])`;
const KEY_DE = String.raw`(?:\d(?![\d ]*\d)|null|eins|zwei|zwo|drei|vier|f[üu]nf|sechs|sieben|acht|neun|raute|stern|taste|[*#])`;
// Turkish puts the key before its verb, with the case ending on it: "çıkış tescil için 5'i", "ikiye basınız".
const KEY_TR = String.raw`(?:\d['’]?(?:y?[ıiuüae])?|biri|bire|ikiy[ie]|üç[üe]|dörd[üe]|beş[ie]|altıy[ıa]|yediy[ie]|sekiz[ie]|dokuz[ua]|sıfır[ıa]|yıldız[ıa]|karey[ie])`;
const PRESS_TR = String.raw`(?:tuşlay(?:ın(?:ız)?|abilirsiniz)|bas(?:ın(?:ız)?|abilirsiniz))(?!\p{L})`;
// JavaScript's \b only knows ASCII letters, so Spanish patterns never put \b next to an accented one.
const KEYPAD_MENU = [
  new RegExp(String.raw`\bpress(?:ing)?\s+(?:the\s+)?${KEY}(?!\w)`, 'i'),
  new RegExp(String.raw`\bdial\s+(?:the\s+)?${KEY}(?!\w)`, 'i'),
  /\bpress (?:any|a) key\b/i,
  // Asking for input now, not describing a later step: New Jersey E-ZPass's queue recording says
  // card numbers "you will be able to enter securely from your telephone keypad", and each replay
  // started the back office on it, so our caller talked into the queue every 3.5 minutes.
  /\b(?<!be (?:able|asked|prompted) to )(?:enter|type|key in)\b[^.?!]{0,60}\b(?:keypad|followed by (?:the )?(?:pound|hash|star))\b/i,
  /\bmenu options\b/i,
  /\bappuyez\b[^.?!]{0,30}\b(?:sur|le)\b/i,
  /\bcomposez\b[^.?!]{0,40}\b(?:zéro|zero|un|deux|trois|quatre|cinq|six|sept|huit|neuf|\d)\b/i,
  new RegExp(String.raw`\b(?:oprima|presione|pulse|marque|digite|teclee)\b[^.?!]{0,30}?\b${KEY_ES}(?!\w)`, 'i'),
  // Apple São Paulo's "Para suporte técnico, pressione um" and "pressione jogo da velha".
  new RegExp(String.raw`\b(?:pressione|tecle|digite|disque|aperte)\b[^.?!]{0,30}?\b${KEY_PT}(?!\w)`, 'i'),
  // "Digitate uno per il ristorante" at Pontejel Bierstube in Cortina went unheard as a menu, so the tone
  // after our key was taken for a voicemail's beep and the call ended as it was being put through (Jan 1).
  new RegExp(String.raw`\b(?:digit(?:are|ate|a|i)|prem(?:ere|ete|a|i)|selezion(?:are|ate|a|i)|schiacci(?:are|ate|a))\b[^.?!]{0,30}?\b${KEY_IT}(?!\w)`, 'i'),
  new RegExp(String.raw`\b(?:dr[üu]cken?|w[äa]hlen?)\b[^.?!]{0,30}?\b${KEY_DE}(?!\w)`, 'i'),
  // The customs office at Dereköy: "çıkış tescil için 5'i, ... operatöre bağlanmak için lütfen 0'ı tuşlayınız".
  // Not known as a menu, the caller talked into it as it pressed the key (call_rg0o4vt369x806t9, Jan 2, 2027).
  new RegExp(String.raw`(?<![\p{L}\d])${KEY_TR}(?!\p{L})[^.?!]{0,20}?(?<!\p{L})${PRESS_TR}`, 'iu'),
];
const ENTER_NUMBER = [
  /\b(?:please )?enter\b[^.?!]{0,60}\b(?:order|account|extension|pin|code|number)\b/i,
  /\b(?:marque|m[aá]rquel[ao]|digite|ingrese|introduzca)\b[^.?!]{0,60}\b(?:extensi[oó]n|n[uú]mero|c[oó]digo|cuenta|pin)/i,
  // "Si conoce el número de extensión, márquela en este momento."
  /\bextensi[oó]n\b[^.?!]{0,40}\bm[aá]rquel[ao]\b/i,
  // "Dahili numarayı biliyorsanız lütfen tuşlayınız."
  new RegExp(String.raw`(?<!\p{L})numara\p{L}*[^.?!]{0,40}(?<!\p{L})${PRESS_TR}`, 'iu'),
];
const WEB_ENTRY = /\b(?:website|web site|browser|online|form|internet|sitio web|p[aá]gina web)\b/i;
const MENU = [...KEYPAD_MENU, ...ENTER_NUMBER];

/** A recording offering keypad choices, or asking for keypad input. */
export function isPhoneMenu(text: string): boolean {
  return MENU.some((re) => re.test(text));
}

// Italian and French too: Besfid & Pianca's "la metto un attimino in attesa" went unheard as a hold, and the
// time limit hung up on James's call to Lugano mid-wait. Portuguese and the rest of French as well, from
// their recordings on our calls: Apple's São Paulo store said "Aguarde na linha enquanto transferimos sua
// ligação" and the time limit ended the call in its queue (call_jvf7hhvgziq5ve5g), and Costco Saint-Jérôme's
// "Veuillez patienter pendant que je transfère votre appel" was missed for want of "patienter". In 30 days
// none of 6 Portuguese calls with a queue and 7 of 12 French ones counted any hold.
// "Please stay on the line" asks us to wait; "I'll stay on the line until you have those details" is
// them waiting on us, so the quiet after it is ours to break (hold.ts QUEUE_RECORDING, likewise).
const HOLD_REQUEST = /\b(?:please hold|on hold|hold on|hold time|wait time|next available|in (?:the )?queue|caller number|hang on|bear with me|(?<!(?:i|we)(?:'?ll| will| can) )(?:stay|remain) on the line|(?:one|just a|give me a) (?:sec(?:ond)?|moment|minute)|let me (?:check|see|look|pull)|(?:being )?transferr?(?:ed|ing)|un moment(?:o|ito)|espere|perm[ií]tame|d[eé]jeme (?:verificar|ver|revisar|buscar)|en espera|permanezca en (?:la )?l[ií]nea|le (?:transfiero|comunico|estamos transfiriendo)|in attesa|(?:un )?attim(?:o|ino)|aspett[ia]|resti in linea|rimanga in linea|attenda in linea|ne quittez pas|patiente[rz]|un (?:petit )?instant|je vous mets en attente|(?:veuillez |merci de )?(?:rester|restez|demeurer|demeurez) en ligne|transf[eéè]r(?:e|er|ons)|transfert|tous nos (?:conseillers|agents|repr[ée]sentants|pr[ée]pos[ée]s|op[ée]rateurs|associ[ée]s) sont|nous recevons (?:actuellement )?un (?:nombre|volume)|votre appel est (?:tr[eè]s )?important|temps d'attente|votre attente|prochain (?:agent|conseiller|repr[ée]sentant|pr[ée]pos[ée]|associ[ée]) disponible|(?:un|juste un) (?:petit )?moment,? s'il vous pla[iî]t|je vais (?:v[ée]rifier|regarder|voir|chercher|demander|consulter)|laissez-moi (?:v[ée]rifier|regarder|voir)|aguarde|permane[çc]a na linha|transfer(?:indo|imos|irei)|vou (?:te |lhe )?transferir|(?:um|s[óo] um) (?:momento|minuto|instante|segundo|segundinho)|todos os nossos (?:atendentes|operadores|consultores|agentes|colaboradores)|sua liga[çc][ãa]o [ée] (?:muito )?importante|(?:nesta|na) fila|tempo (?:estimado |m[ée]dio )?de espera|deixe-me (?:localizar|verificar|ver|checar|consultar)|deixa eu (?:ver|verificar|checar)|vou (?:verificar|checar|consultar))\b/i;

/**
 * Japanese queue and transfer recordings ("しばらくお待ちください", "オペレーターにおつなぎいたします",
 * "お電話が大変混み合っております"). No \b: word boundaries don't exist between Japanese characters.
 */
// "少々確認いたしますので、お時間いただいてもよろしいでしょうか": a rep going to check.
export const JA_WAIT = /(?:お待ちください|お待ち下さい|しばらくお待ち|少々お待ち|おつなぎ(?:いた)?します|おつなぎするまで|お繋ぎ(?:いた)?します|混み合って|込み合って|確認(?:いた)?しますので|お調べ(?:いた)?しますので|少々お時間|お時間(?:を)?いただ(?:いて|け)(?:も)?(?:よろしい|ますか))/;
/** A Japanese recording offering keys ("2、を押してください"). */
export const JA_KEYPAD = /押してください/;

/** Sentence ends: English punctuation followed by a space, or Japanese full stops, which have none. */
export const SENTENCE_END = /[.?!]+\s+|[。？！]+/;

/** A few more words of the clause, up to its end, never running on into the next ("and I'll transfer you"). */
const CLAUSE_TAIL = String.raw`(?: (?!(?:and|then|but|so)\b)[\w']+){1,6}`;
/**
 * The other side offering to wait for us while we find something: "If you need a moment to locate
 * it, I'll wait", "take your time", "just tell me when you're ready". Its "a moment" is ours to take,
 * not theirs to ask for. Apple's order line said just that while our caller looked up a zip code,
 * and the talk after it was billed as a person's hold (call_zbn22mc7kgp1vhvu, Dec 16). So is a
 * survey's "please take a moment and let us know how we did": a clinic's, played once its rep had
 * gone, started a person's hold, which keeps a line open past the call's limit for someone who
 * isn't coming back (call_mwa0c075yegyt7ct, Dec 16). Each runs to the end of its clause, so a
 * request to wait said alongside one still counts.
 */
const OFFER_TO_WAIT = new RegExp(
  String.raw`\b(?:` +
    [
      String.raw`(?:i|we)(?:'?ll| will| can| could| don'?t mind| (?:am|'m|are|'re) (?:happy|glad|willing) to) (?:wait(?:ing)?|hold(?:ing)?|stay on the line|remain on the line)(?: (?:a|one|just a|a few|a couple(?: of)?) (?:sec(?:ond)?s?|moments?|minutes?|mins?))?(?: for you| (?:while|until) you${CLAUSE_TAIL})?`,
      String.raw`(?:if|when|whenever|in case) you (?:need|want|would like|'d like) (?:a |an |one |some |more |a little |a few |a couple(?: of)? |just a |a bit (?:of |more )?)?(?:sec(?:ond)?s?|moments?|minutes?|mins?|time|while)(?: (?:to|for|while)${CLAUSE_TAIL})?`,
      String.raw`take (?:all )?(?:of )?(?:your|the) time(?: you need)?|take as (?:long|much time) as you need|no (?:rush|hurry)`,
      String.raw`(?:just )?(?:tell me|let me know) (?:when(?:ever)?|once|as soon as) you(?:'re| are) ready|(?:whenever|when) you(?:'re| are) ready`,
      String.raw`take (?:a |one |just a |a quick |a brief |a short |a few )?(?:sec(?:ond)?s?|moments?|minutes?|mins?) (?:to|and) (?:let us know|tell us|rate|answer|complete|share|give us|fill out|take (?:a|our|this))(?:${CLAUSE_TAIL})?`,
    ]
      .map((p) => `(?:${p})`)
      .join('|') +
    String.raw`)(?=\s*(?:$|[,.;!?]|(?:i|we)\b))`,
  'gi',
);

/** Their words with any offer of theirs to wait for us, or a survey's ask for a moment of ours, taken out (OFFER_TO_WAIT), to judge what is left. */
export function withoutOffersToWait(text: string): string {
  return text.replace(OFFER_TO_WAIT, ' ');
}

/**
 * The other side's latest sentence asked us to wait (a hold, a transfer, "let me check"), so any
 * quiet that follows is theirs to break, not ours. Their offer to wait for us is not that.
 */
export function asksUsToWait(text: string): boolean {
  const sentences = text.trim().split(SENTENCE_END).filter(Boolean);
  const last = withoutOffersToWait(sentences[sentences.length - 1] ?? '');
  return HOLD_REQUEST.test(last) || JA_WAIT.test(last);
}

const PROMISES = [
  /\b(?:let me|lemme) (?:check|see|look|find out)\b/i,
  /\bhang on\b/i,
  /\bi'?ll (?:check|find out|ask)\b/i,
  /\b(?:good)?bye\b/i,
  /\bhave a (?:good|great|nice|wonderful) (?:one|day|night|evening|afternoon|weekend)\b/i,
  /\b(?:adi[oó]s|hasta luego|hasta pronto|chao|chau|buenas noches)\b/i,
  /\bque tenga(?:s)? (?:un |una )?buen[oa]s? (?:d[ií]a|noche|tarde|fin de semana)\b/i,
  // \b only knows ASCII letters, so Greek words are bounded by \p{L} instead.
  /(?:^|\P{L})(?:αντ[ιί]ο|καλην[υύ]χτα|καλ[οό] (?:βρ[αά]δυ|απ[οό]γευμα|σαββατοκ[υύ]ριακο)|καλ[ηή] συν[εέ]χεια|να ?['’]?(?:στε|ε[ιί]στε) καλ[αά])(?!\p{L})/iu,
  // German, French, Italian and Portuguese goodbyes went unseen: call_2tu8ltcnltknt45z's caller ended
  // "Vielen Dank und dann noch nen schönen Tag für Sie. Tschüss!", they said "Ja, danke, tschüss", and
  // the line sat 46s until signedOff heard their tschüss. Only words that never open a call count:
  // "Guten Tag" and "Schönen guten Tag", "Bonjour", "Bonsoir", "buongiorno", "ciao" and "bom dia" are
  // hellos too. "Auf Wiederhören" is German's phone goodbye.
  /\b(?:tsch[uü]ss?(?:i|le)?|(?:auf )?wieder(?:sehen|seh'?n|h[oö]ren|h[oö]r'?n|schau(?:e)?n)|sch[oö]nen (?:tag|abend|nachmittag|feierabend|sonntag)|sch[oö]nes wochenende|sch[oö]ne woche)\b/i,
  // "Bis dann", "bis bald" and "bis später" end a call as a sentence of their own, not as a deadline
  // ("Können Sie mir das bis später schicken?").
  /(?:^|[.!?,]\s*)(?:(?:also|okay|ok|gut|super|alles klar|na dann|dann|ja) )?bis (?:dann|bald|sp[äa]ter)[\s.!]*$/iu,
  // The caller saying it is hanging up: "Ich lege jetzt auf", and call_xogq1dyai72r5qp7's French voicemail,
  // whose message ended "Merci. Je raccroche." and was held open 68s more.
  /\b(?:ich leg(?:e)?|leg(?:e)? ich) (?:(?:jetzt|dann|nun|mal|gleich) )*auf(?=\s*(?:[.!,]|$))/i,
  /\bje (?:vais )?raccroch(?:e|er)\b/i,
  // Not "à la prochaine", "alla prossima" or "até a próxima": they run on into "semaine", "settimana",
  // "semana", next week, as often as they say goodbye.
  /(?:^|\P{L})(?:au revoir|bonne (?:journ[ée]e|soir[ée]e|nuit|continuation|fin de (?:journ[ée]e|soir[ée]e|semaine))|bon (?:week-?end|apr[èe]s-midi)|à bient[ôo]t)(?!\p{L})/iu,
  /\b(?:arrivederci|arrivederla|buona (?:giornata|serata|notte|continuazione)|buonanotte|buon (?:proseguimento|fine settimana|weekend)|a presto)\b/i,
  /(?:^|\P{L})(?:tchau|adeus|at[ée] (?:logo|breve)|tenha (?:um|uma) (?:bom|boa|[óo]tim[oa]|excelente) (?:dia|tarde|noite|fim de semana|semana)|bom fim de semana)(?!\p{L})/iu,
];

/**
 * "Γεια σας" is hello as much as goodbye. It ends the caller's line as a goodbye only once the caller
 * has said what it called about: an opening "Γεια σας!" answered "Γεια σας" isn't the call ending.
 */
const GREEK_HELLO_OR_BYE = /(?:^|\P{L})γ[εέ]ι[αά] σ(?:[αά]ς|ου)[\s,.!]*$/iu;
const OPENING_CHARS = 60;

function greekGoodbye(lines: TranscriptLine[], i: number): boolean {
  if (!GREEK_HELLO_OR_BYE.test(lines[i].text)) return false;
  const before = lines.slice(0, i).filter((l) => l.role === 'caller').reduce((n, l) => n + l.text.trim().length, 0);
  return before >= OPENING_CHARS;
}

/** Their reply opening with a goodbye, perhaps after a word ("Cool. Bye.", "Okay bye, ...", "Ja, tschüss, ..."). */
const OPENS_WITH_GOODBYE = /^[\s,.!]*(?:[a-z']+[\s,.!]+)?(?:(?:good-?)?bye|tsch[uü]ss?|auf wieder(?:sehen|h[oö]ren)|au revoir|arrivederci|tchau|adeus)\b/i;

/**
 * The other side only closing the call after our caller's goodbye: "you too", "de nada", "buenas noches",
 * "Yeah, you're welcome. Thank you for calling Penn State Health" (that one left Juan's booked call
 * silent for 47s until the time limit).
 */
// Their goodbye often splits around ours ("You have a good" / "Bye." / "day Buh-bye"), so the tail
// of a closing phrase ("day", "you", "one") and noises ("uh-huh", "[gulp]") count as closing too.
// The whole line has to be closing words, so a plain "ja", "merci" or "grazie" counts here though
// never in our caller's own goodbye, and so do the hellos that are also goodbyes ("buongiorno",
// "bom dia"); "Bonjour, merci de patienter" from someone picking up is not a closing. No words
// read two ways (one listed in two languages, "bye bye" as one word or two, "thank you" as one or
// "thank" + "you"): each repeat doubles the readings of a line that isn't closing, and one with 16
// "bye bye"s took a second to rule out.
const CLOSING_WORDS = [
  // English
  String.raw`ok(?:ay)?|alright|all right|yeah|yep|yes|sure|thank(?:s| you) for calling(?: [\w'&-]+){0,6}|thanks?|you too|same to you|bye(?:-bye)?|goodbye|good ?night|have a (?:good|great|nice|wonderful) (?:one|day|night|evening)|take care|you'?re welcome|no problem|mhm|mm-?hm+|uh-?huh|buh[- ]?bye|\[[^\]]*\]?|day|night|evening|one|weekend|you`,
  // Spanish
  String.raw`de nada|gracias|igualmente|buenas noches|buen d[ií]a|adi[oó]s|hasta luego|chao`,
  // Greek
  String.raw`γ[εέ]ι[αά](?: σ(?:[αά]ς|ου))?|(?:σας )?ευχαριστ(?:[ωώ]|ο[υύ]με)(?: (?:π[αά]ρα )?πολ[υύ])?|κι εγ[ωώ]|κι εσ[εέ]ις|επ[ιί]σης|αντ[ιί]ο|χα[ιί]ρετε|καλην[υύ]χτα|καλημ[εέ]ρα|καλ[οό] (?:βρ[αά]δυ|απ[οό]γευμα)|καλ[ηή] (?:συν[εέ]χεια|μ[εέ]ρα|βραδι[αά])|να ?['’]?(?:στε|ε[ιί]στε) καλ[αά]|εντ[αά]ξει|ν[αά]ι|παρακαλ[ωώ]|οκ[εέ]ι?|μχμ`,
  // German: "Ja, danke, tschüss" (call_2tu8ltcnltknt45z)
  String.raw`ja(?:wohl)?|genau|gut|super|alles klar|(?:vielen |herzlichen )*dank(?:e)?(?:[ -]?sch[öo]n| sehr)?|bitte(?:[ -]?sch[öo]n| sehr)?|gern(?:e)?(?: geschehen)?|ebenfalls|gleichfalls|(?:ihnen|dir|euch) auch|tsch[üu]ss?|tschau|(?:auf )?wieder(?:sehen|seh'?n|h[öo]ren|h[öo]r'?n|schau(?:e)?n)|(?:noch )?(?:(?:einen|nen) )?sch[öo]nen (?:tag|abend|feierabend|sonntag)(?: noch)?|sch[öo]nes wochenende|bis (?:dann|bald|sp[äa]ter)`,
  // French
  String.raw`oui|ouais|d['’]accord|parfait|tr[èe]s bien|merci(?: beaucoup| bien| à vous)?|de rien|je vous en prie|avec plaisir|pas de (?:probl[èe]me|souci)|(?:à )?vous (?:aussi|de m[êe]me)|toi aussi|pareillement|[ée]galement|au revoir|salut|bonsoir|bonne (?:journ[ée]e|soir[ée]e|nuit|continuation|fin de (?:journ[ée]e|soir[ée]e|semaine))|bon (?:week-?end|apr[èe]s-midi)|à (?:bient[ôo]t|la prochaine|plus)`,
  // Italian
  String.raw`s[ìi]|certo|va bene|perfetto|grazie(?: mille| tante| a lei| a te)?|prego|di niente|si figuri|figurati|altrettanto|anche a (?:lei|te|voi)|arrivederci|arrivederla|ciao|buongiorno|buonasera|buona (?:sera|giornata|serata|notte|continuazione)|buonanotte|buon (?:pomeriggio|proseguimento|fine settimana|weekend)|a presto|alla prossima`,
  // Portuguese
  String.raw`sim|t[áa] (?:bom|bem|[óo]timo)|est[áa] bem|beleza|valeu|(?:muito )?obrigad[oa](?: voc[êe])?|eu que agrade[çc]o|por nada|(?:pra|para) (?:voc[êe]|o senhor|a senhora)|tamb[ée]m|tchau|adeus|at[ée] (?:logo|mais|breve|a pr[óo]xima)|tenha (?:um|uma) (?:bom|boa|[óo]tim[oa]|excelente) (?:dia|tarde|noite|fim de semana|semana)|bom dia|boa tarde|boa noite|bom fim de semana|um abra[çc]o`,
];
const CLOSING = new RegExp(String.raw`^[\s,.!]*(?:(?:${CLOSING_WORDS.join('|')})[\s,.!]*)+$`, 'i');

const PROMISES_ALL = PROMISES.map((re) => new RegExp(re.source, `${re.flags}g`));

/**
 * "One sec" promises something only when the caller stops there or goes on to say what it's off to
 * do. Followed by its own answer it is filler: each "One sec. No." to UPS's speech menu was taken for
 * an unkept promise, and every forced hand-off had the caller add "I'll wait." to the answer the menu
 * was listening to (call_g7srt2hej1cneur4, 2026-12-19).
 */
const FILLER = /\b(?:one|just a) (?:sec(?:ond)?|moment|minute)\b/gi;
/**
 * The rest of the filler's own phrase ("one moment longer, please", "just a sec here") and what answers
 * nothing: "okay", "gotcha", "understood", "hmm", "thanks for waiting", a noise the transcript bracketed.
 */
const FILLER_TAIL =
  /^(?:[\s,.!…-]+|\[[^\]]*\]|(?:please|here|now|longer|more|okay|ok|alright|so|um+|uh+|hm+|mm+|mhm|mm-hm+|hm+-hm+|uh-huh|gotcha|got it|understood|i understand|i see|noted|and|then|thanks? (?:you )?for (?:waiting|holding|your patience))\b)*/i;
/**
 * The caller going on to say what it, or someone it's waiting on, is off to do: "while I grab that",
 * "I'll bring them on", "I'm checking that", "Robin is getting the code".
 */
const ANNOUNCES_ACTION =
  /^(?:while\b|(?:just )?(?:let me|lemme|let's|give me|gimme)\b|hold on\b|hang on\b|bear with me\b|i'?ll\b|i will\b|i'?m (?:just |still |now )?(?:gonna|going to|checking|getting|grabbing|bringing|pulling|looking|connecting|transferring|dialing|calling|adding|asking|waiting|on it)\b|(?:checking|getting|grabbing|bringing|pulling|looking|connecting|transferring|dialing|calling|ringing)\b|[\p{L} .-]{1,30}?(?:\bis|\bare|['’]s|['’]re) (?:just |now |still )?(?:getting|grabbing|checking|pulling|looking|bringing|joining|coming|dialing|calling|connecting)\b)/iu;

/** Where the last "one sec" that promises something ends, or -1 when every one was followed by the caller's answer. */
function fillerPromiseEnd(text: string): number {
  let end = -1;
  for (const m of text.matchAll(FILLER)) {
    const after = text.slice(m.index + m[0].length);
    const rest = after.slice(FILLER_TAIL.exec(after)![0].length);
    if (!/[\p{L}\p{N}]/u.test(rest) || ANNOUNCES_ACTION.test(rest)) end = Math.max(end, m.index + m[0].length);
  }
  return end;
}
/** A question mark: Latin, full-width, or the Greek one (U+037E; an ASCII ";" is a semicolon too often to count). */
const QUESTION_MARK = /[?？;]/;

/**
 * The caller said it would go do something (look something up, hang up) that needs the back office,
 * and asked them nothing after it. A question in a later sentence hands the turn to them: "One sec.
 * Sorry, Sam can't come to the phone, but can you confirm...?" waits on their answer, not on us
 * (call_jhxh2ohnntx04d22, whose back office rang in the patient the task said not to bring on).
 * One closing the promise's own sentence ("Let me check on that, okay?") asks nothing new.
 */
export function promisesAction(text: string): boolean {
  let end = fillerPromiseEnd(text);
  for (const re of PROMISES_ALL) for (const m of text.matchAll(re)) end = Math.max(end, m.index + m[0].length);
  if (end < 0) return false;
  const rest = text.slice(end);
  const sentenceEnd = SENTENCE_END.exec(rest);
  return !sentenceEnd || !QUESTION_MARK.test(rest.slice(sentenceEnd.index + sentenceEnd[0].length));
}

const MENU_FAILURE = [
  /\bno (?:input|selection|entry|response) (?:was )?(?:received|detected)\b/i,
  /\b(?:did not|didn't|haven't|have not) receive (?:your |an? )?(?:input|selection|entry|response)\b/i,
  /\b(?:entry|selection|input) (?:is |was )?(?:invalid|not (?:recognized|recognised|valid))\b/i,
  /\b(?:don't|do not|didn't|did not) (?:recognize|recognise) (?:that|your) (?:entry|selection|input)\b/i,
  /\b(?:exceeded|maximum number of) (?:the )?(?:maximum number of )?attempts\b/i,
  /\bif this (?:has )?answered your question\b/i,
  /\bno (?:hemos|he|se ha) recibido (?:su |ninguna )?(?:selecci[oó]n|respuesta|opci[oó]n|entrada)/i,
  /\b(?:selecci[oó]n|opci[oó]n|entrada)\b[^.?!]{0,20}\b(?:no es v[aá]lida|inv[aá]lida|incorrecta)/i,
  /\bexcedido el (?:n[uú]mero )?(?:m[aá]ximo )?(?:de )?intentos/i,
  // Migros: "Eksik ya da hatalı tuşlama yaptınız".
  /(?<!\p{L})(?:hatalı|yanlış|geçersiz) (?:bir )?tuşlama|tuşlama yapmadınız/iu,
  /\b(?:return|visit|go to|click on)\b[^.?!]{0,100}\b(?:warehouse|website|web site|customer service page|return or replace)\b/i,
];
const HUMAN_GREETING_ES = /\b(?:mi nombre es|le habla|en qu[eé] (?:le|lo|la|les) (?:puedo|podemos) (?:ayudar|servir))\b/i;
const HUMAN_GREETING = [/(?:^|[.!?\n])\s*(?:my name is\b|how (?:can|may) i (?:help|assist)\b|thank you for (?:holding|waiting)\b)/i, HUMAN_GREETING_ES];
const WAIT_OR_PERSON = [
  /\b(?:please (?:hold|stay on the line|remain on the line)|on hold|all (?:our )?representatives are busy|call (?:is )?being transferred)\b/i,
  /(?:^|[.!?\n])\s*(?:hello\b|hi\b|my name is\b|how (?:can|may) i (?:help|assist)\b|thank you for (?:holding|waiting)\b)/i,
  /\b(?:por favor (?:espere|permanezca en (?:la )?l[ií]nea)|todos nuestros (?:representantes|agentes|operadores) (?:est[aá]n )?ocupados|(?:est[aá] )?siendo transferida|le (?:estamos )?transfiriendo)\b/i,
  /(?:^|[.!?\n¿¡])\s*hola\b/i,
  /(?<!\p{L})(?:lütfen (?:bekleyin|hatta kalın)|hattan ayrılmayın)|(?:^|[.!?\n])\s*(?:alo|merhaba)(?!\p{L})/iu,
  HUMAN_GREETING_ES,
];

function lastMatch(text: string, patterns: RegExp[]): number {
  let index = -1;
  for (const pattern of patterns) {
    for (const match of text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) index = Math.max(index, match.index);
  }
  return index;
}

/**
 * The keypad offer at `at` is a voicemail's own recording control, after its request for a
 * message: "Record your message at the tone. Press any key or stop talking to end the recording."
 * Read as a menu waiting on its key, it kept our caller off the line for the whole recording:
 * Beatrix Parties recorded only "...dining room available" of the message, then the back office
 * pressed re-record five times into the same muting before saving it. A review menu after the
 * recording (save, listen, re-record) is still a menu.
 * The control can sit in the sentence before the key: Zack's carrier voicemail said "Record your
 * message after the tone. Simply hang up when done. Or for delivery options, press the pound sign",
 * and the caller was held silent for a key while it recorded nothing, until "Goodbye" (2026-11-14).
 */
function recordingControl(text: string, at: number): boolean {
  const sentenceStart = (i: number) => Math.max(...['.', '?', '!', '\n'].map((c) => text.lastIndexOf(c, i))) + 1;
  const own = sentenceStart(at);
  const start = own > 1 ? sentenceStart(own - 2) : own;
  const end = text.slice(at).search(/[.?!\n]/);
  return RECORDING_CONTROL.test(text.slice(start, end < 0 ? text.length : at + end)) && VOICEMAIL_PROMPT.test(text.slice(0, at));
}
const RECORDING_CONTROL = /\b(?:(?:end|finish|stop|complete)\b[^.?!]{0,20}\brecording|finished recording|when (?:you(?:'re| are| have|'ve) )?(?:finished|done)|(?:aufnahme|aufzeichnung|nachricht)\b[^.?!]{0,20}\b(?:beenden|abschlie(?:ß|ss)en)|wenn sie fertig sind|(?:terminare|interrompere|concludere)\b[^.?!]{0,20}\bregistrazione|al termine (?:del messaggio|della registrazione))\b/i;

const KEY_DIGITS: Record<string, string> = { zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', star: '*', asterisk: '*', pound: '#', hash: '#' };
const KEY_WORD = new RegExp(String.raw`(?<!\w)${KEY}(?!\w)`, 'gi');

/** The one key a prompt names, or null when it names none or several. */
function onlyKeyOffered(text: string): string | null {
  const keys = new Set([...text.toLowerCase().matchAll(KEY_WORD)].map(([key]) => KEY_DIGITS[key] ?? key));
  return keys.size === 1 ? [...keys][0] : null;
}

const withoutKeys = (text: string) => text.replace(KEY_WORD, ' ');

/** Recognize keypad intent, not acknowledgments such as "you pressed two" or ordinary filler. */
function spokenKeypadDigits(text: string): string | null {
  const action = new RegExp(String.raw`\b(?:press(?:ing)?|dial(?:ing)?|enter(?:ing)?|send(?:ing)?|select(?:ing)?|choos(?:e|ing)|try(?:ing)?|hit(?:ting)?|tap(?:ping)?|now|next)[\s,:]+(?:the\s+)?(${KEY}(?:[\s,]+${KEY})*)(?!\w)`, 'gi');
  let keys = new RegExp(String.raw`^\s*(${KEY})[.!?\s]*$`, 'i').exec(text)?.[1];
  for (const match of text.matchAll(action)) {
    if (!/\b(?:don't|do not|not|never)\s*$/i.test(text.slice(0, match.index))) keys = match[1];
  }
  return keys ? [...keys.toLowerCase().matchAll(new RegExp(KEY, 'g'))].map(([key]) => KEY_DIGITS[key] ?? key).join('') : null;
}

export type MissedHandoff = { reason: 'menu' | 'menu_recovery' | 'keypad' | 'promise' | 'voicemail_left' | 'greeting_waiting' | 'signed_off'; line: TranscriptLine; menuContext?: string };
type MenuSnapshot = { text: string; end: number; at: number; callerEnd: number };
type KeypadAttempt = { digits: string; prompt: string; inputEnd: number; at: number };
/** A key pressed on the call, as its history keeps it across a session reset (MenuRecovery.pressed). */
export type KeyPress = { digits: string; prompt: string };

/**
 * How far the other side's transcript runs behind their audio. Words transcribed this soon after a key
 * press were spoken before it: the rest of the menu it answered, not a reply to it. Taking them for a
 * new menu pressed the same key again into whatever came next (Structure Properties got 4 twice,
 * Klingbeil 0 three times, Gordon-Clifford 2 twice, 2026-11-09).
 */
export const KEY_TRANSCRIPT_LAG_MS = 2_000;

/** A prompt's consecutive word pairs, accents and case aside: enough of a menu's wording to tell it from another menu's. */
function wordPairs(text: string): Set<string> {
  const words = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.slice(1).map((word, i) => `${words[i]} ${word}`));
}

/**
 * Whether two prompts are one menu played again: nearly all of the shorter one's word pairs are in
 * the other. A looping recording is cut at different points each time it is transcribed, while a
 * submenu that takes the same key ("for reservations press 1" after "for English press 1") shares
 * the "press 1" phrasing and little of the rest.
 */
export function sameMenu(a: string, b: string, fewest = 4): boolean {
  const [x, y] = [wordPairs(a), wordPairs(b)];
  const [shorter, longer] = x.size <= y.size ? [x, y] : [y, x];
  if (shorter.size < fewest) return false;
  let shared = 0;
  for (const pair of shorter) if (longer.has(pair)) shared++;
  return shared / shorter.size >= 0.8;
}

/**
 * The menu has offered its keys and started over: an offer has come round again, in nearly the same
 * words (sameMenu, which also tells "press 1" from "press 2"). Any offer, not only the first, whose
 * transcript can be garbled where it began mid-sentence. A greeting that loops
 * without resting never gives the pause a menu's choice waits for: Costco Terrebonne's "pour
 * poursuivre en français, appuyez sur le 1. For English message, press two" played every 7.5s with
 * no gap over 0.6s, and three calls to Quebec Costcos heard it for two minutes without pressing a
 * key (call_fmu3tfyie2qr0w8g, 2026-11-28).
 */
export function menuStartedOver(text: string): boolean {
  const offers = text.split(SENTENCE_END).filter(isPhoneMenu);
  return offers.some((offer, i) => offers.slice(i + 1).some((later) => sameMenu(offer, later)));
}

/** A prompt from its first key offer on, without the welcome or apology before it. */
function choices(text: string): string {
  const first = Math.min(...KEYPAD_MENU.map((re) => text.search(re)).filter((at) => at >= 0), text.length);
  const before = text.slice(0, first);
  return text.slice(Math.max(...['.', '?', '!', '\n'].map((c) => before.lastIndexOf(c))) + 1);
}
const KEY_REJECTED = /\b(?:did(?:n't| not)|do(?:n't| not)|could(?:n't| not)) (?:recogni[sz]e|get|catch|understand) (?:that|your (?:entry|selection|input|response))\b/i;

/** Fresh IVR input is tracked separately: a transcript line can span several menus. */
export class MenuRecovery {
  private input = '';
  private boundary = 0;
  private at = 0;
  private menuContext = '';
  private personSpeaking = false;
  private attempts: KeypadAttempt[] = [];
  private earlier: KeyPress[] = [];
  private callerInput = '';
  private callerBoundary = 0;
  private callerAt = 0;
  private observedCallerEnd = 0;

  observe(delta: string, at: number): void {
    // Providers may omit sentence punctuation between turns. Preserve that turn boundary, but never
    // inside a word our caller talked over: "0'ı tuş" and "layınız" on two lines offered no key, and
    // the customs office's 5 was never pressed (call_pqhuzd1b8lpqpkch, 2027-01-02).
    const midWord = /\p{L}$/u.test(this.input) && /^\p{Ll}/u.test(delta);
    if (this.callerInput.length > this.observedCallerEnd && !midWord) this.input += '\n';
    this.observedCallerEnd = this.callerInput.length;
    this.input += delta;
    this.at = at;
    // A person can give website instructions too. Those are not a new phone menu.
    const fresh = this.input.slice(this.boundary);
    if (HUMAN_GREETING.some((re) => re.test(fresh)) || lastMatch(fresh, WAIT_OR_PERSON) > lastMatch(fresh, MENU)) {
      this.personSpeaking = true;
      this.menuContext = '';
      this.boundary = this.input.length;
      this.callerBoundary = this.callerInput.length;
      return;
    }
    // Still the prompt the last key answered: it belongs to that press, not to a new menu.
    const last = this.attempts.at(-1);
    if (last && at - last.at < KEY_TRANSCRIPT_LAG_MS && last.inputEnd >= this.boundary) {
      last.inputEnd = this.input.length;
      this.boundary = this.input.length;
    }
  }

  observeCaller(delta: string, at: number): void {
    this.callerInput += delta;
    this.callerAt = at;
  }

  snapshot(): MenuSnapshot {
    return { text: this.input.slice(this.boundary).trim(), end: this.input.length, at: this.at, callerEnd: this.callerInput.length };
  }

  /** Fresh input offering keypad options or rejecting a choice, not yet answered or handed to a person. */
  private openMenu(snapshot: MenuSnapshot): (MissedHandoff & { snapshot: MenuSnapshot }) | null {
    const menu = lastMatch(snapshot.text, this.personSpeaking || WEB_ENTRY.test(snapshot.text) ? KEYPAD_MENU : MENU);
    const failure = this.menuContext && !this.personSpeaking ? lastMatch(snapshot.text, MENU_FAILURE) : -1;
    if (Math.max(menu, failure) < 0 || lastMatch(snapshot.text, WAIT_OR_PERSON) > Math.max(menu, failure)) return null;
    if (failure < menu && recordingControl(snapshot.text, menu)) return null;
    return { reason: failure > menu ? 'menu_recovery' : 'menu', line: { role: 'them', text: snapshot.text, at: snapshot.at }, snapshot };
  }

  /** A keypad menu is waiting on its choice. */
  awaitingKey(): boolean {
    return this.openMenu(this.snapshot()) !== null;
  }

  /** The line has offered keypad options since a person last spoke: it is a phone menu. */
  heardMenu(): boolean {
    return (Boolean(this.menuContext) && !this.personSpeaking) || this.awaitingKey();
  }

  pending(): (MissedHandoff & { snapshot: MenuSnapshot }) | null {
    const snapshot = this.snapshot();
    const menu = this.openMenu(snapshot);
    if (menu) return menu;
    const spoken = this.callerInput.slice(this.callerBoundary).trim();
    const digits = spokenKeypadDigits(spoken);
    if (!this.menuContext || this.personSpeaking || !digits) return null;
    const last = this.attempts.at(-1);
    // A spoken confirmation arriving after its tool result must not press the same key twice.
    if (last?.digits === digits && snapshot.end <= last.inputEnd) return null;
    return { reason: 'keypad', line: { role: 'caller', text: spoken, at: this.callerAt }, menuContext: this.menuContext, snapshot: { ...snapshot, at: Math.max(snapshot.at, this.callerAt) } };
  }

  checked(snapshot: MenuSnapshot): void {
    // Input may have switched to a person while a keypad request was in flight.
    if (snapshot.end < this.boundary) return;
    if (lastMatch(snapshot.text, MENU) >= 0) this.menuContext = snapshot.text;
    if (lastMatch(snapshot.text, KEYPAD_MENU) >= 0) this.personSpeaking = false;
    this.boundary = Math.max(this.boundary, snapshot.end);
    this.callerBoundary = Math.max(this.callerBoundary, snapshot.callerEnd);
  }

  /** The same keys again with nothing new heard since they went in: a duplicate, not a fresh choice. */
  repeats(digits: string): boolean {
    return this.attempts.at(-1)?.digits === digits && this.keyUnanswered();
  }

  /**
   * The menu the last key answered has played again, so that key most likely never registered. Either
   * it gets the same key again, or it is a spam check, which asks for another key each time in the
   * same words: XL Smart's "please press seven to continue your call to designated number", then 9,
   * then 3, each pressed until it hung up (call_pcnuk51ewr2hxtsq, 2027-01-01). A menu that says it
   * didn't recognize the key and offers the same choices has not heard it whichever key is next.
   * Only the choices are compared: Emirates' came after a welcome the first time and after "Sorry, we
   * didn't recognize that" the second, and four keys went in unheard (call_73tqy9jgzyf52jjy, 2027-01-02).
   */
  keyNotHeard(digits: string): boolean {
    const last = this.attempts.at(-1);
    if (!last || this.keyUnanswered()) return false;
    // A forced hand-off (checked) has already taken the menu out of the fresh input when its key comes.
    const text = this.snapshot().text || this.menuContext;
    // Told outright that the key wasn't recognized, one short offer is enough to go by: "For English,
    // press one", before its Arabic half was transcribed (call_t3f8ifsofhmeh0jx, 2027-01-02).
    const rejected = KEY_REJECTED.test(text);
    if (last.digits === digits || rejected) return sameMenu(last.prompt, text) || sameMenu(choices(last.prompt), choices(text), rejected ? 2 : 4);
    return onlyKeyOffered(last.prompt) === last.digits && onlyKeyOffered(text) === digits && sameMenu(withoutKeys(last.prompt), withoutKeys(text));
  }

  /** A key went in and the other side has said nothing since, past the rest of the prompt it answered. */
  keyUnanswered(): boolean {
    const last = this.attempts.at(-1);
    return last !== undefined && this.input.length <= last.inputEnd;
  }

  /**
   * A tone now answers our key, not a caller's message: the line has said nothing since the key went
   * in, and the menu it answered never spoke of leaving one.
   */
  toneAfterKey(): boolean {
    return this.keyUnanswered() && !/messag|mensa[jg]|nachricht|voice ?mail|mailbox|segreteria|r[ée]pondeur|buz[óo]n|correio/i.test(this.attempts.at(-1)!.prompt);
  }

  /** Call only after the carrier accepts DTMF, consuming input from before submission. */
  submitted(digits: string, snapshot: MenuSnapshot, at: number): void {
    this.attempts.push({ digits, prompt: snapshot.text || this.menuContext, inputEnd: snapshot.end, at });
    this.checked(snapshot);
    if (spokenKeypadDigits(this.callerInput.slice(this.callerBoundary)) === digits) this.callerBoundary = this.callerInput.length;
  }

  /**
   * The keys pressed before a session reset, as pressed() gave them. For history() only: where
   * their prompts ran in the old instance's input went with it.
   */
  restore(keys: KeyPress[]): void {
    this.earlier = keys;
  }

  /** The latest keys pressed on the call, kept across a session reset (restore). */
  pressed(): KeyPress[] {
    return [...this.earlier, ...this.attempts.map((a) => ({ digits: a.digits, prompt: a.prompt.slice(-600) }))].slice(-8);
  }

  history(): string {
    return this.pressed().map((key, i) => `${i + 1}. Keypad submitted: ${key.digits}. Prompt: ${key.prompt}`).join('\n') || '(no keypad input has been submitted)';
  }
}

/**
 * The caller's latest promise, with no delegation since it started and not already forced.
 * MenuRecovery handles menus independently of transcript timestamps and delegation events.
 */
export function missedHandoff(lines: TranscriptLine[], lastHandoffAt: number, forced: ReadonlySet<number>): MissedHandoff | null {
  // Their "buenas noches" after our caller's "bye" still leaves that goodbye unhandled: look past it.
  // So does a goodbye they keep talking after ("Cool. Bye. The call is not ended..."): the back
  // office reads what followed and either hangs up or answers it.
  let i = lines.length - 1;
  while (i >= 0 && (lines[i].role === 'note' || (lines[i].role === 'them' && (CLOSING.test(lines[i].text.trim()) || OPENS_WITH_GOODBYE.test(lines[i].text))))) i--;
  const last = lines[i];
  if (!last) return null;
  if (last.role === 'caller' && (promisesAction(last.text) || greekGoodbye(lines, i)) && last.at > lastHandoffAt && !forced.has(last.at)) return { reason: 'promise', line: last };
  return null;
}

/**
 * A promise or goodbye said into a hold: their last words asked us to wait and nobody has come on
 * since, so no one heard it. SpotHero's queue said "Please hold while we connect you", our caller
 * mumbled "Bye. Just holding", and the back office hung up 23s in (call_miyb5icu6a76jpdw, Jan 1).
 * Words that give the hold up ("I'll call back later, bye") still count.
 */
const GIVES_UP = /\b(?:call|try|ring|phone)(?:ing)?\b[^.?!]{0,20}\b(?:back|again|later|another|tomorrow)\b|\bhang(?:ing)? up\b/i;
export function saidIntoHold(lines: TranscriptLine[], miss: MissedHandoff): boolean {
  const theirs = lines.filter((l) => l.role === 'them').at(-1);
  return theirs !== undefined && theirs.at < miss.line.at && asksUsToWait(theirs.text) && !GIVES_UP.test(miss.line.text);
}

/**
 * The caller has left its message on voicemail: the latest line is ours, spoken after the beep (or
 * after the greeting asked for a message), and the line has gone quiet. A message ending "thank you!" has no goodbye for missedHandoff to see, and
 * an unhung voicemail bills every silent minute up to the cap.
 */
export function voicemailLeft(lines: TranscriptLine[], beepAt: number | null, forced: ReadonlySet<number>): MissedHandoff | null {
  // Recording starts at the carrier's beep or, when it heard none, the greeting's own "leave a message".
  // A menu option ("to leave a message, press 3") is not a recording starting.
  const prompt = messagePrompt(lines);
  const recordingFrom = beepAt ?? prompt?.at ?? null;
  if (recordingFrom === null) return null;
  if (prompt && pickedUpAfter(lines, prompt)) return null;
  if (conversedSince(lines, recordingFrom)) return null;
  let i = lines.length - 1;
  while (i >= 0 && lines[i].role === 'note') i--;
  const last = lines[i];
  if (!last || last.role !== 'caller' || last.at < recordingFrom || forced.has(last.at)) return null;
  // A message, not the "Hi!" it starts with; transcripts split it across lines between greeting fragments.
  const words = lines.filter((l) => l.role === 'caller' && l.at >= recordingFrom).reduce((n, l) => n + l.text.trim().split(/\s+/).filter(Boolean).length, 0);
  return words >= MESSAGE_WORDS ? { reason: 'voicemail_left', line: last } : null;
}
/** Fewer words than this from our caller are its "Hi!" or "Hmm.", not a message. */
const MESSAGE_WORDS = 4;

/**
 * A person has been talking with our caller since recording began, in any language: they answered
 * it at least twice, and nothing they said since asks for a message again (a greeting replaying
 * under our message alternates with it line by line). A recording never answers back. Sichuan
 * Airlines' "this call may be recorded" tone was taken for a voicemail beep; its agent then talked
 * with our caller for three minutes, and when the agent went quiet looking up a fare, the caller's
 * last question was taken for a message left and the call was hung up mid-lookup (call_c4k2qqfebvxxsf9p).
 * An answer is their whole turn, and says something: a greeting's tail lands in fragments between
 * the first words of our message ("Hi," / "hang" / "I'm" / "up."), which are not answers.
 * In a week of beeps (2026-12-30), voicemails had at most one answer after it, people three or more.
 */
function conversedSince(lines: TranscriptLine[], from: number): boolean {
  const since = lines.filter((l) => l.role !== 'note' && l.at > from);
  if (asksForMessage(since.filter((l) => l.role === 'them').map((l) => l.text.trim()).join(' '))) return false;
  let lastOurs = since.length - 1;
  while (lastOurs >= 0 && since[lastOurs].role !== 'caller') lastOurs--;
  let answers = 0;
  for (let i = 1; i < lastOurs; i++) {
    if (since[i].role !== 'them' || since[i - 1].role !== 'caller') continue;
    let turn = '';
    for (let j = i; j < lastOurs && since[j].role === 'them'; j++) turn += since[j].text;
    if ((turn.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= ANSWER_CHARS) answers++;
  }
  return answers >= PERSON_ANSWERS;
}
/** Their replies to our caller since recording began that make it a conversation, not a recording. */
const PERSON_ANSWERS = 2;
/** Letters or digits in a reply that make it an answer rather than a greeting's stray fragment. */
const ANSWER_CHARS = 6;

/**
 * How many times the other side has answered our caller since `from`: a turn of theirs right after
 * one of ours that says something (ANSWER_CHARS) and is no phone menu or voicemail prompt. A user's
 * wait for a person (session.ts checkPersonWait) counts a person by it. Unlike conversedSince, an
 * answer our caller hasn't replied to yet counts: whoever just answered may be a person talking.
 */
export function personAnswers(lines: TranscriptLine[], from: number): number {
  const since = lines.filter((l) => l.role !== 'note' && l.at >= from);
  let answers = 0;
  for (let i = 1; i < since.length; i++) {
    if (since[i].role !== 'them' || since[i - 1].role !== 'caller') continue;
    let turn = '';
    for (let j = i; j < since.length && since[j].role === 'them'; j++) turn += ` ${since[j].text}`;
    if ((turn.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= ANSWER_CHARS && !isPhoneMenu(turn) && !asksForMessage(turn)) answers++;
  }
  return answers;
}

/**
 * The voicemail is recording (the carrier's beep at `beepAt`) and our caller has said fewer than
 * MESSAGE_WORDS into it, with nothing from their side since: its message stopped short, or never
 * started (session.ts restartStalledMessage).
 */
export function messageStalled(lines: TranscriptLine[], beepAt: number | null): boolean {
  if (beepAt === null) return false;
  const since = lines.filter((l) => l.role !== 'note' && l.at >= beepAt);
  if (since.some((l) => l.role === 'them')) return false;
  return since.reduce((n, l) => n + l.text.trim().split(/\s+/).filter(Boolean).length, 0) < MESSAGE_WORDS;
}

/**
 * A message left after a greeting that asked for one, on a line the carrier never flagged: the
 * greeting is the other side's last word, and only our caller has spoken since. A person who asks
 * for a message mid-call keeps talking, so an earlier "leave a message" never counts.
 */
export function messageAfterGreeting(lines: TranscriptLine[], forced: ReadonlySet<number>): MissedHandoff | null {
  const theirs = lines.filter((l) => l.role === 'them');
  const last = theirs.length - 1;
  if (last < 0) return null;
  if (asksForMessage(theirs[last].text) || asksForMessage(greetingUpTo(theirs, last))) return voicemailLeft(lines, null, forced);
  // A recording that turned us away is no more coming back than one that asked for a message.
  return turnedAway(greetingUpTo(theirs, last)) ? voicemailLeft(lines, theirs[last].at, forced) : null;
}

/**
 * A recording turning the call away: nobody will come to the phone on this call. Episcopal
 * Community Services' menus ended in "Our apologies, we can't take your call right now. ... Please
 * give us a call back." It never asked for a message and the carrier had called the line a person,
 * so our caller's callback message after it was never taken as one, and the silent line was held
 * open as a hold, its limit extended 15 minutes.
 */
const TURN_AWAY = /\b(?:please (?:give us a )?call (?:us )?(?:back|again)|give us a call back|call (?:us )?(?:back|again) (?:later|tomorrow|another time|at another time|during (?:our )?(?:normal |regular )?(?:business|office) hours|on the next business day)|(?:please )?try (?:your call |calling )?again later|(?:we are|we're|(?:our|the) (?:office|offices|clinic|store|shop|restaurant) (?:is|are)) (?:now |currently )?closed|outside (?:of )?(?:our )?(?:normal |regular )?(?:business|office) hours)\b/i;

/** One sentence turning the call away, not a menu option ("to request a call back, press 2"). */
export function turnsAway(sentence: string): boolean {
  return TURN_AWAY.test(sentence) && !isPhoneMenu(sentence);
}

/**
 * Their words turned the call away and nothing from there on picks up, asks us to wait, or offers
 * a menu: "we're closed, please stay on the line for the answering service" is still a wait, and
 * "we're closed today, but how can I help?" is a person.
 */
function turnedAway(text: string): boolean {
  const all = sentences(text);
  let i = all.length - 1;
  while (i >= 0 && !turnsAway(all[i])) i--;
  if (i < 0) return false;
  const from = all.slice(i).join(' ');
  return !PICKED_UP.test(from) && !HOLD_REQUEST.test(from) && !isPhoneMenu(all.slice(i + 1).join(' '));
}

/**
 * A voicemail greeting asked for a message, went quiet, and our caller has not left one: the
 * recording has started even though no beep was detected. Gamrat Lalonde's French greeting
 * ("veuillez laisser un message après le signal sonore") never beeped for the carrier, and the
 * caller sat silent 50s, said "j'attends le bip", until the voicemail gave up on an empty message.
 * A few words from our caller ("Hmm.") are not a message. Asked once per greeting.
 */
export function greetingWaiting(lines: TranscriptLine[], forced: ReadonlySet<number>): MissedHandoff | null {
  const prompt = messagePrompt(lines);
  // A queue can offer voicemail and keep us waiting ("leave a message after the tone, or stay on
  // the line"); a hold request before the offer is over once it comes ("Please stay on the line.
  // I'm sorry, this person is not available. If you would like to leave an additional message...").
  if (!prompt || forced.has(prompt.at) || pickedUpAfter(lines, prompt) || HOLD_REQUEST.test(afterAsk(lines, prompt))) return null;
  const words = lines.filter((l) => l.role === 'caller' && l.at >= prompt.at).reduce((n, l) => n + l.text.trim().split(/\s+/).filter(Boolean).length, 0);
  return words < MESSAGE_WORDS ? { reason: 'greeting_waiting', line: prompt } : null;
}

/**
 * A greeting waiting on a message (greetingWaiting), on a line the carrier took for a person: only
 * when nothing from the request on is a question. A person asks ("would you like to leave a
 * message?", "hello? are you still there?") and would get a voicemail left on them; a recording
 * tells ("to leave a message, wait for the tone").
 */
export function greetingWaitingUnflagged(lines: TranscriptLine[], forced: ReadonlySet<number>): MissedHandoff | null {
  const miss = greetingWaiting(lines, forced);
  return miss && !/[?？]/.test(afterAsk(lines, miss.line)) ? miss : null;
}

/**
 * Their words up to line i, with the few lines before it: a greeting streams in fragments
 * ("please leave" / "a" / "message after the" / "tone"), and no one fragment asks for a message.
 */
const GREETING_FRAGMENTS = 4;
function greetingUpTo(theirs: TranscriptLine[], i: number): string {
  return theirs.slice(Math.max(0, i - GREETING_FRAGMENTS + 1), i + 1).map((l) => l.text.trim()).join(' ');
}

/**
 * Their line where the latest request for a message is complete, carrying the greeting text it
 * finishes. A line asking on its own comes first: joining pulls an earlier "press four" in, and a
 * menu never asks. Recording starts where the request is first complete, not at the greeting's
 * last fragment: "call you back. Thank" / "you" can land after our message has begun.
 */
function messagePrompt(lines: TranscriptLine[]): TranscriptLine | undefined {
  const theirs = lines.filter((l) => l.role === 'them');
  const asks = (i: number) => asksForMessage(theirs[i].text) || asksForMessage(greetingUpTo(theirs, i));
  let i = theirs.length - 1;
  while (i >= 0 && !asks(i)) i--;
  if (i < 0) return undefined;
  const latest = i;
  while (i > 0 && asks(i - 1) && !askedAgainAfterMessage(lines, theirs, i, latest)) i--;
  return asksForMessage(theirs[i].text) ? theirs[i] : { ...theirs[i], text: greetingUpTo(theirs, i) };
}

/**
 * Their lines from i to latest ask for a message by themselves, after a message of ours: the
 * greeting played again, a new request rather than the end of the one before. West Capital
 * Lending's greeting replayed when our message began before its recording did, and taking the
 * replay for the first greeting's tail counted the unrecorded message as left after it: nothing
 * asked the caller to leave it again, and the line sat silent 7 minutes until the time limit
 * (2026-11-16). A fragment trailing our message ("Thank" / "you") asks only joined to what came before.
 */
function askedAgainAfterMessage(lines: TranscriptLine[], theirs: TranscriptLine[], i: number, latest: number): boolean {
  const ours = lines.filter((l) => l.role === 'caller' && l.at > theirs[i - 1].at && l.at < theirs[i].at);
  const words = ours.reduce((n, l) => n + l.text.trim().split(/\s+/).filter(Boolean).length, 0);
  return words >= MESSAGE_WORDS && asksForMessage(theirs.slice(i, latest + 1).map((l) => l.text.trim()).join(' '));
}

/**
 * Someone picked up after the greeting asked for a message: forwarded lines ring a person while
 * the voicemail plays, and a receptionist's "Good afternoon, Haileybury Beach Motel, how can I help
 * you" ran on in the same line as "at the tone, please record your message". Counting that as a
 * message left hung up on her mid-sentence. Only what follows the prompt counts: voicemail
 * greetings say "thanks for calling" before it.
 */
function pickedUpAfter(lines: TranscriptLine[], prompt: TranscriptLine): boolean {
  return PICKED_UP.test(afterAsk(lines, prompt));
}

/** What they said after the prompt's last request for a message. */
function afterAsk(lines: TranscriptLine[], prompt: TranscriptLine): string {
  const ask = [...prompt.text.matchAll(new RegExp(VOICEMAIL_PROMPT.source, 'gi'))].pop();
  return [prompt.text.slice(ask ? ask.index! + ask[0].length : 0), ...lines.filter((l) => l.role === 'them' && l.at > prompt.at).map((l) => l.text)].join(' ');
}

/** A person answering the phone, as opposed to a greeting that is still recording. */
const PICKED_UP = /\b(?:how (?:else )?(?:can|may) (?:i|we) (?:help|assist)|what can (?:i|we) do for you|(?<!have a |a very |enjoy your )good (?:morning|afternoon|evening)|(?:this is|it'?s) \w+(?: \w+)? speaking|en qu[eé] (?:le|lo|la) (?:puedo|podemos) (?:ayudar|servir)|comment (?:puis-je|pouvons-nous|est-ce que je peux) vous aider|en quoi (?:puis-je|pouvons-nous) vous aider|buen(?:os d[ií]as|as tardes|as noches))\b/i;

/**
 * A greeting asking for a message, not a menu option for one ("to leave a message, press 3"). Only
 * the sentence asking is judged: the recording's own controls follow it ("At the tone, please
 * record your message. When you have finished recording, you may hang up or press one for more
 * options"), and reading those as a menu held One Jackson Place's voicemail open 46s.
 */
export function asksForMessage(text: string): boolean {
  return sentences(text).some((sentence) => {
    const clause = requestClause(sentence);
    return clause !== null && !isPhoneMenu(clause) && !SPOKEN_MESSAGE_OPTION.test(clause);
  });
}

/**
 * The part of a sentence that asks for a message, from the menu option before it: a transcript
 * can run a whole menu and the voicemail it transfers to together with no full stop ("...To
 * return to the previous menu, press the pound key Please wait while your call is being
 * transferred Please leave a message after the tone"), and judged whole that read as a menu,
 * so Episcopal Community Services' voicemail held a silent line 5 minutes. An option's own
 * "press 1 to leave a message" keeps the option with it.
 */
function requestClause(sentence: string): string | null {
  const ask = sentence.search(VOICEMAIL_PROMPT);
  if (ask < 0) return null;
  let from = 0;
  for (const key of sentence.slice(0, ask).matchAll(KEY_PRESS)) from = key.index! + key[0].length;
  return from && !OPTION_BOUND.test(sentence.slice(from, ask)) ? sentence.slice(from) : sentence;
}
const KEY_PRESS = new RegExp(String.raw`\b(?:press(?:ing)?|dial)\s+(?:the\s+)?${KEY}(?:\s+(?:key|button|sign))?(?!\w)`, 'gi');
/**
 * Words between a key and the request that keep the request in its option: "press 1 to leave a
 * message", "press 2, or if…", "press the star key at any time to leave a voicemail".
 */
const OPTION_BOUND = /^[\s,;:–-]*(?:to|for|or|and|if|when|now)\b|\b(?:to|for|or|and)\s*$/i;

/**
 * Its sentences, with one opening "and"/"or" kept on the sentence before: transcripts cut a menu
 * option in two ("…simply press zero. And leave us a message with the best way to reach you.").
 */
function sentences(text: string): string[] {
  return text.trim().split(SENTENCE_END).reduce<string[]>((all, s) => (all.length && /^(?:and|or)\b/i.test(s) ? [...all.slice(0, -1), `${all.at(-1)} ${s}`] : [...all, s]), []);
}

/** A spoken menu's option for a message: "for anything else, say contact to leave a message for our community team". */
const SPOKEN_MESSAGE_OPTION = /\bsay\b[^.?!]{0,40}\bto (?:leave|record)\b|\bto (?:leave|record)\b[^.?!]{0,60}\bsay\b/i;

/** A greeting asking for a message: where a voicemail starts recording when the carrier hears no beep. */
// "Leave me a name or a number", "leave us a voicemail", "leave your name, date of birth, and reason
// for your call", "leave full name, date of birth, best contact number": asking for a name is
// asking for a message. So is an AI receptionist's "please provide your name and a brief message".
// Hangul has no \b, so Korean sits outside it. French sits outside it too: an accented last letter
// ("tonalité") is no word character, so \b after it never matches. "Pour laisser un message" and
// "para dejar un mensaje" lead into a menu option ("..., appuyez sur le 3"), not a request.
// "After the tone" asks for a message unless all it wants is a name: Google Voice's screener says
// "please state your name after the tone and Google Voice will try to connect you", then rings the
// person. Taken for a voicemail, our caller's introduction was its message and the call hung up on
// the ringing (Fairy Meadow Flowers, 2026-11-13 and 11-14).
const VOICEMAIL_PROMPT = /삐\s?소리\s?(?:후|가 나면)|메시지를\s?(?:녹음|남겨)|\b(?<!\bpour (?:nous |me )?)(?:laiss(?:er|ez)(?:-(?:nous|moi)| (?:nous|moi))? (?:(?:un |votre )?(?:bref |court |petit )?message|vos coordonn[ée]es|votre nom)|apr[eè]s (?:le (?:signal(?: sonore)?|bip|top(?: sonore)?)|la tonalit[ée])|au (?:signal sonore|bip)|enregistr(?:er|ez) votre message)(?![\wÀ-ÿ])|\b(?<!\bper )lasci(?:are|ate|a|i)(?:ci|mi)? (?:un |il (?:suo|tuo|vostro) )?(?:breve )?messaggio\b|\b(?:dopo il|al) (?:segnale(?: acustico)?|bip|tono)\b|\b(?:leave (?:me |us )?(?:a |an |your )?(?:brief |short |quick |detailed |additional )?(?:message|voice ?mail|(?:full |first and last )?name)|(?:provide|state) your name and (?:a |your )?(?:brief |short )?message|(?<!\b(?:state|say|record) your (?:full |first and last )?name )(?:after|at) the (?:tone|beep)|record your message|(?<!\bpara )d[eé]ja(?:r|me)? (?:un|su) mensaje|d[eé]je(?:me)? (?:un|su) mensaje|(?<!\b(?:diga|grabe) su nombre )despu[eé]s del tono|nach dem (?:signalton|piepton|ton)|hinterlass(?:en sie|e) (?:mir )?(?:eine|ihre) nachricht)\b/i;

/**
 * The caller asked to be called, texted or emailed back and nobody answered: a voicemail the carrier
 * never flagged and whose greeting was never transcribed. Across past calls, a person always
 * answered such a message within ~26s; voicemails recorded silence for minutes, until "you have
 * exceeded maximum voicemail duration". The session asks only after UNANSWERED_MS of silence.
 */
export function messageUnanswered(lines: TranscriptLine[], forced: ReadonlySet<number>): MissedHandoff | null {
  let i = lines.length - 1;
  while (i >= 0 && lines[i].role === 'note') i--;
  const last = lines[i];
  if (!last || last.role !== 'caller' || forced.has(last.at)) return null;
  let k = i;
  while (k > 0 && lines[k - 1].role !== 'them') k--;
  const message = lines.slice(k, i + 1).filter((l) => l.role === 'caller').map((l) => l.text).join(' ');
  // A question is put to a person, who may be quietly looking it up: "can you confirm whether…?".
  if (message.trim().endsWith('?')) return null;
  return message.trim().split(/\s+/).length >= 8 && CALLBACK_REQUEST.test(message) ? { reason: 'voicemail_left', line: last } : null;
}

/**
 * A recording that said goodbye ("…through the Help section of your app. Goodbye"), or turned the
 * call away, and left the line open. The session asks only after UNANSWERED_MS of silence, so a
 * person's goodbye has long since been answered or hung up.
 */
export function signedOff(lines: TranscriptLine[], forced: ReadonlySet<number>): MissedHandoff | null {
  let i = lines.length - 1;
  while (i >= 0 && lines[i].role === 'note') i--;
  const last = lines[i];
  if (!last || last.role !== 'them' || forced.has(last.at)) return null;
  return /\b(?:good-?bye|adi[oó]s|auf wiedersehen|auf wiederh[oö]ren|tsch[uü]ss?|au revoir|arrivederci|arrivederla|tchau|adeus)\W*$/i.test(last.text.trim()) || turnedAway(last.text) ? { reason: 'signed_off', line: last } : null;
}

/** "Please call back at…", "text Michael at four one five…": what a voicemail message asks for. */
// French too: "Vous pouvez nous rappeler au ..." (call_aihc4eblepn5p0jz), "rappelez <name> au ..." (call_xogq1dyai72r5qp7).
const CALLBACK_REQUEST = /\b(?:call (?:me|him|her|us|them) back|call back|callback number|text (?:me|him|her|us|them)|email (?:me|him|her|us|them)|reply (?:by|to|at)|reach (?:(?:me|him|her|us|them) )?(?:back )?at|(?:call|text)(?: or (?:call|text))? \w+ at|please call (?:\d|zero|one|two|three|four|five|six|seven|eight|nine)|give (?:me|him|her|us|them) a call|(?:my|his|her|our|the) (?:callback )?number is|devu[eé]lva(?:me|nos)? la llamada|ll[aá]me(?:me|nos)? (?:al|a)|(?:me|nos) (?:puede|podr[ií]a) llamar|r[uü]ckruf|ruf (?:mich|uns) (?:zur[uü]ck|an)|rappel(?:ez|er|le)|joindre au|(?:mon|notre) num[ée]ro est)\b/i;

/** What the back office is told when the session starts it because the voice model didn't. */
/**
 * `lookup`: an incoming call whose back office can bring up more open tasks than the line was told
 * (session.ts open_task). Its line says "One sec, let me pull that up." before handing off for one, and
 * when it says it and carries on instead, the hand-off it owes is that look-up: offered only ask_user,
 * end_call and press_digits, it handed off nothing, and a business calling back about the 21st of 25
 * open tasks had a message taken instead of the task finished (call_0zzcx7skrwoocqx2, Dec 14, 2026).
 */
export function forcedHandoffMessage(miss: MissedHandoff, lines: TranscriptLine[], keypadHistory = '(no keypad input has been submitted)', lookup = false, noNumber = false): string {
  const recent = lines
    .slice(-8)
    .map((l) => `${l.role}: ${l.text.trim()}`)
    .join('\n');
  const what =
    miss.reason === 'keypad'
      ? `The caller announced a keypad action but no matching keypad submission followed. Speaking a key does not press it. Use press_digits if the announced action is still needed and supported by the task and the menu. Do not repeat a key already submitted or speak an acknowledgment. Stay silent while a person speaks or during hold.\n\nCaller's unfulfilled keypad action:\n${miss.line.text}\n\nActive menu instructions:\n${miss.menuContext}\n\nKeypad history (carrier accepted these requests; navigation may still have failed):\n${keypadHistory}`
      : miss.reason === 'voicemail_left'
      ? 'The caller has left its voicemail message after the beep. The call is done: hand off end_call now, and write nothing.'
      : miss.reason === 'greeting_waiting'
      ? `The voicemail greeting asked for a message and the line has been quiet since, so it is recording now, even though no beep was reported. Leave your message now, in the greeting's language: ${voicemailMessage(noNumber)}. When the task says not to leave a voicemail or a message, say nothing and hand off end_call now. Otherwise hand off end_call after the message.`
      : miss.reason === 'signed_off'
      ? 'The other side said goodbye, or a recording said nobody can take the call, and the line has been silent since. The call is done: hand off end_call now, and write nothing.'
      : miss.reason !== 'promise'
      ? `The latest phone menu needs attention. ${miss.reason === 'menu_recovery' ? 'It reported missing/invalid input or led to recorded instructions instead of completing the task.' : 'Choose from the fully heard options.'} Use press_digits for an announced option that serves the task or reaches a person, and when the menu offers a person's line beside its AI assistant or automated-service line, press the person's key whichever digit it is. Wait if the options are incomplete. If a choice led to instructions only, use an announced back/main-menu option, then another relevant route such as other questions or a representative. Never assume 0, star or pound works when it was not offered. Do not repeat an unsuccessful route unchanged. Stay silent on hold or while a person speaks. A voicemail after a message was left needs end_call; at its review menu (save, listen, re-record), press the save key, never re-record. If there is no supported route left, ask_user or end_call according to the brief.\n\nFresh menu input:\n${miss.line.text}\n\nKeypad history (carrier accepted these requests; navigation may still have failed):\n${keypadHistory}`
      : `The caller said it would do something but never handed it off. Do it now: ${lookup ? "if it said it would pull something up, or they're returning a call, hand off to look up the task they're calling about; " : ''}if they asked for something the caller does not have, ask_user; if the call is over, end_call; if a menu needs a key, press_digits.`;
  return `${what} If nothing is actually needed, write nothing.

Latest conversation:
${recent}`;
}

/**
 * A question is out to the person and the line has gone quiet with someone waiting on us. GPT-Live
 * only speaks when it hears something, so without this it sits silent until the answer lands
 * (Spectrum heard 41s of nothing after "Already sent" while a one-time code came back). The line has to
 * fit the question: told to say "Is there another way to look it up?", the caller said it twice to a
 * rep waiting for Jeremy to rescan a QR code, the second time a minute later.
 */
export function holdingLineMessage(question: string, owner: string): string {
  return `You're waiting on ${owner}'s answer to: "${question.slice(0, 300)}". The line has gone quiet and they're waiting on you. Right now, say one short casual line that fits what you're waiting for: if it's a detail they could find another way, say you don't have it yet and ask if there's another way to look it up; if ${owner} is trying something or checking something, say you're still waiting on them. This is for this moment only: after you've said it, don't say it again. Carry on with anything else you can accomplish using the facts you have. Don't make up the answer.`;
}

/** What the user sent while a phone menu has the caller on hold, for the back office to act on now (session.ts actOnUpdate). */
export function updateOnHoldMessage(owner: string, message: string, lines: TranscriptLine[], keypadHistory: string): string {
  const recent = lines
    .slice(-8)
    .map((l) => `${l.role}: ${l.text.trim()}`)
    .join('\n');
  return `${owner} just sent this update while the call is on hold in a phone system: ${message}

Act only if the update itself asks for it to happen on the line now: press_digits for a key they named, or for an option the menu offered that they're now asking for (the callback, the operator), even if the menu has finished playing; end_call if they want the call over now. Anything to ask or tell a person waits until one picks up: write nothing, press nothing and keep the place in line, whatever the menu offered. Never write a line to say: nobody is listening.

Keypad history (carrier accepted these requests; navigation may still have failed):
${keypadHistory}

Latest conversation:
${recent}`;
}

/**
 * When the user asked to be patched in on a condition ("as soon as a person picks up"), the
 * back office checks each time the other side finishes speaking, rather than trusting the voice
 * model to notice.
 */
export function connectCheckMessage(connectWhen: string, owner: string, lines: TranscriptLine[]): string {
  const recent = lines
    .slice(-6)
    .map((l) => `${l.role}: ${l.text.trim()}`)
    .join('\n');
  return `${owner} asked to be patched into this call: ${connectWhen}. If the latest conversation meets that condition, connect_person now. Otherwise write nothing.

Latest conversation:
${recent}`;
}
