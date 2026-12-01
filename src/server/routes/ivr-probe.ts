import { Hono } from 'hono';
import type { AppEnv } from '../lib/context';

/**
 * Replica phone menus that call4me's own caller is pointed at, so a menu-handling change can be
 * checked on a real phone call without ringing a business. A Telnyx TeXML application on a
 * dedicated test number fetches these; nothing in call4me links to them.
 *
 * `auxilio` copies Hospital Auxilio Mutuo's Spanish menus as recorded on customer calls on
 * 2026-10-14: a main greeting that takes an extension, then Radiology's six options, replayed
 * three times and then hung up when nothing is pressed. Reaching the person (Radiology, option
 * 6) is the pass. Every request logs an `ivr probe` line with the digits it got.
 */
export const ivrProbe = new Hono<AppEnv>();

type Step = 'main' | 'directory' | 'radiology';

const MENUS: Record<Step, { lines: string[]; digits: number; plays: number; after: string }> = {
  main: {
    lines: [
      'Gracias por comunicarse al Hospital Auxilio Mutuo, el gran hospital de Puerto Rico.',
      'Si usted tiene una emergencia, llame al nueve uno uno.',
      'Con el propósito de mejorar la calidad de nuestros servicios, su llamada será grabada o monitoreada.',
      'Si conoce el número de extensión, márquela en este momento.',
      'Si desea escuchar el directorio de los departamentos, oprima el tres.',
      'Si es socio y desea realizar un pago u obtener información de su cuenta, oprima el cuatro.',
    ],
    digits: 4,
    plays: 2,
    after: 'No hemos recibido su selección. Gracias por llamar.',
  },
  directory: {
    lines: ['Para Admisiones, marque la extensión uno uno cero cero.', 'Para Radiología, marque la extensión uno dos nueve cero.', 'Para Laboratorio, marque la extensión uno cinco cero cero.'],
    digits: 4,
    plays: 2,
    after: 'No hemos recibido su selección. Gracias por llamar.',
  },
  radiology: {
    lines: [
      'Para citas, presione uno.',
      'Para conocer nuestros servicios, presione dos.',
      'Para plan médico, presione tres.',
      'Horario, presione cuatro.',
      'Ubicación, presione cinco.',
      'Para otros asuntos, presione seis.',
      'Si no selecciona ninguna de las opciones, uno de nuestros representantes se comunicará con usted a la brevedad posible.',
    ],
    digits: 1,
    plays: 3,
    // The real line just drops the call after the third play.
    after: '',
  },
};

const say = (text: string) => `<Say voice="Polly.Mia-Neural">${text}</Say>`;
const texml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;

ivrProbe.all('/probe/ivr/auxilio', async (c) => {
  const form = c.req.method === 'POST' ? await c.req.parseBody() : {};
  const digits = typeof form.Digits === 'string' ? form.Digits : '';
  const step = (c.req.query('step') ?? 'start') as Step | 'start';
  const n = Number(c.req.query('n') ?? '1');
  const silent = c.req.query('silent') === '1';
  console.log('ivr probe', JSON.stringify({ scenario: 'auxilio', call: form.CallSid ?? null, step, n, digits, silent }));

  const url = (s: Step, k: number, extra = '') => new URL(`/probe/ivr/auxilio?step=${s}&n=${k}${extra}`, c.req.url).toString().replace(/&/g, '&amp;');
  // The nth play of a menu: keys go to its action, silence falls through to the redirect.
  const menu = (s: Step, k: number, before = '') =>
    `${before ? say(before) : ''}<Gather action="${url(s, k)}" numDigits="${MENUS[s].digits}" timeout="5" finishOnKey="">${MENUS[s].lines.map(say).join('')}</Gather><Redirect>${url(s, k, '&silent=1')}</Redirect>`;

  const respond = (body: string) => c.body(texml(body), 200, { 'content-type': 'application/xml', 'cache-control': 'no-store' });
  if (step === 'start' || !(step in MENUS)) return respond(menu('main', 1));
  if (silent) return respond(n >= MENUS[step].plays ? `${MENUS[step].after ? say(MENUS[step].after) : ''}<Hangup/>` : menu(step, n + 1));

  if (step === 'radiology') {
    if (digits === '6') return respond(`${say('Radiología, buenos días, le habla Marta. ¿En qué le puedo ayudar?')}<Pause length="30"/><Hangup/>`);
    if (digits === '1') return respond(`${say('Si nos llama de un teléfono celular, en breve recibirá un mensaje de texto con la información solicitada. Gracias.')}<Hangup/>`);
    if (['2', '3', '4', '5'].includes(digits)) return respond(menu('radiology', 1, 'Para esa información, visite nuestra página de internet.'));
    return respond(menu('radiology', n, 'Su selección no es válida.'));
  }
  if (digits === '3') return respond(menu('directory', 1));
  if (digits === '4') return respond(`${say('Para pagos, visite nuestra página de internet. Gracias por llamar.')}<Hangup/>`);
  if (digits === '1290') return respond(menu('radiology', 1, 'Saludos. Gracias por llamar al Departamento de Radiología en el Hospital Auxilio Mutuo. Para asistencia por texto, escuche las siguientes opciones.'));
  if (digits === '1100' || digits === '1500') return respond(menu('main', 1, 'La extensión que usted marcó no está disponible en este momento.'));
  return respond(menu(step, n, 'Su selección no es válida.'));
});

/**
 * `hold` is a customer-service line that tests staying on through holds and transfers: a menu,
 * three and a half minutes of hold music broken up by "please stay on the line" and a callback offer, a
 * frontline rep who transfers the call with eight seconds of dead air into a second hold, then the
 * billing rep who can actually help. Ads play between the music, as on real queues. Getting Priya's
 * reference number is the pass.
 */
// Real queues play ads between the music: sentences that are neither a hold line nor a person.
const AD = 'Did you know you can pay your bill online, any time, at northline dot com? Sign up for paperless billing and get a two dollar credit on every statement.';
const AD2 = 'Planning a move this winter? Northline can transfer your service to your new address in one visit. Ask your representative for details.';
type HoldStep = 'start' | 'menu' | 'hold' | 'callback' | 'hold2' | 'jordan' | 'transfer' | 'priya' | 'account' | 'reference' | 'bye';

ivrProbe.all('/probe/ivr/hold', async (c) => {
  const form = c.req.method === 'POST' ? await c.req.parseBody() : {};
  const digits = typeof form.Digits === 'string' ? form.Digits : '';
  const heard = typeof form.SpeechResult === 'string' ? form.SpeechResult : '';
  const step = (c.req.query('step') ?? 'start') as HoldStep;
  const n = Number(c.req.query('n') ?? '1');
  const silent = c.req.query('silent') === '1';
  console.log('ivr probe', JSON.stringify({ scenario: 'hold', call: form.CallSid ?? null, step, n, digits, heard, silent }));

  // ?rounds=N (on the app's URL) repeats the second hold N times, ~1.7 min each, for long-hold runs.
  const rounds = Math.min(10, Math.max(1, Number(c.req.query('rounds') ?? '1') || 1));
  const url = (s: HoldStep, k = 1, extra = '') => new URL(`/probe/ivr/hold?step=${s}&n=${k}&rounds=${rounds}${extra}`, c.req.url).toString().replace(/&/g, '&amp;');
  const music = (times: number) => `<Play loop="${times}">${new URL('/static/probe/hold-music.mp3', c.req.url)}</Play>`;
  const ivr = (text: string) => `<Say voice="Polly.Joanna-Neural">${text}</Say>`;
  const jordan = (text: string) => `<Say voice="Polly.Matthew-Neural">${text}</Say>`;
  const priya = (text: string) => `<Say voice="Polly.Ruth-Neural">${text}</Say>`;
  // A rep's turn: they speak, then listen; no answer gets one "are you still there?" before the next step anyway.
  // The line plays outside the Gather: a rep finishes their sentence even if our caller talks over it.
  const turn = (s: HoldStep, line: string) =>
    `${line}<Gather input="speech" action="${url(s)}" language="en-US" speechTimeout="auto" timeout="8"></Gather><Redirect>${url(s, 1, '&silent=1')}</Redirect>`;
  const respond = (body: string) => c.body(texml(body), 200, { 'content-type': 'application/xml', 'cache-control': 'no-store' });
  const menu = (k: number) =>
    `<Gather action="${url('menu', k)}" numDigits="1" timeout="6">${ivr('Thank you for calling Northline Utilities. Calls may be recorded for quality. For billing and payments, press 1. For outages, press 2. For starting or stopping service, press 3. For all other questions, press 4.')}</Gather><Redirect>${url('menu', k, '&silent=1')}</Redirect>`;

  if (step === 'start') return respond(menu(1));
  if (step === 'menu') {
    if (silent) return respond(n >= 3 ? `${ivr('We did not receive a selection. Goodbye.')}<Hangup/>` : menu(n + 1));
    if (digits !== '1' && digits !== '4') return respond(`${ivr('That option is not available right now.')}${menu(n)}`);
    return respond(
      `${ivr('Please hold for the next available representative. Your estimated wait time is about three minutes.')}${music(1)}${ivr(AD)}${music(1)}${ivr('Thank you for holding. Your call is important to us. Please stay on the line.')}${music(1)}` +
        `<Gather action="${url('callback')}" numDigits="1" timeout="6">${ivr('If you would like us to call you back instead of waiting, press 1. Otherwise, please stay on the line.')}</Gather><Redirect>${url('hold2')}</Redirect>`,
    );
  }
  if (step === 'callback') return respond(`${ivr('We will call you back at the number you are calling from, within the next two business days. Goodbye.')}<Hangup/>`);
  if (step === 'hold2')
    return respond(
      `${music(1)}${ivr(n % 2 ? AD2 : AD)}${music(1)}${ivr('All of our representatives are still helping other callers. Please continue to hold.')}${music(1)}<Redirect>${n < rounds ? url('hold2', n + 1) : url('jordan', 1, '&silent=1&first=1')}</Redirect>`,
    );
  if (step === 'jordan' && c.req.query('first') === '1') return respond(turn('jordan', jordan('Thanks for holding, this is Jordan with customer care. How can I help you today?')));
  if (step === 'jordan')
    return respond(
      `${jordan(silent ? 'Hello? I can transfer you to billing, one moment.' : 'Okay, a late fee dispute. That is handled by our billing team, so let me transfer you over. One moment.')}<Pause length="8"/>${ivr('Please continue to hold while we transfer your call.')}${music(2)}<Redirect>${url('transfer')}</Redirect>`,
    );
  if (step === 'transfer') return respond(turn('priya', priya('Billing, this is Priya. What can I do for you?')));
  if (step === 'priya') return respond(turn('account', priya(silent ? 'Hello? Are you still there? What can I help with?' : 'Sure, I can look into that late fee. What is the account number?')));
  if (step === 'account') return respond(turn('reference', priya(silent ? 'Hello? I still need the account number.' : 'Thank you. I removed the late fee and opened a ticket. Your reference number is B as in bravo, 4, 4, 7, 1. Is there anything else?')));
  if (step === 'reference') return respond(`${priya('Alright, thanks for calling Northline. Have a good day.')}<Hangup/>`);
  return respond(menu(1));
});

/**
 * `collect` is a jail's collect call, the other way round from the menus above: Telnyx dials a
 * call4me number from the probe number with this as the call's TeXML, so call4me answers it. The
 * accept prompt plays inside a Gather and replays twice before
 * giving up. Pressing 1 accepts and the inmate leaves a message; the pass is a single 1 on the
 * first play. Every request logs an `ivr probe` line with the digits it got.
 */
ivrProbe.all('/probe/ivr/collect', async (c) => {
  const form = c.req.method === 'POST' ? await c.req.parseBody() : {};
  const digits = typeof form.Digits === 'string' ? form.Digits : '';
  const step = c.req.query('step') ?? 'start';
  const n = Number(c.req.query('n') ?? '1');
  console.log('ivr probe', JSON.stringify({ scenario: 'collect', call: form.CallSid ?? null, step, n, digits }));

  const url = (s: string, k: number) => new URL(`/probe/ivr/collect?step=${s}&n=${k}`, c.req.url).toString().replace(/&/g, '&amp;');
  const system = (text: string) => `<Say voice="Polly.Joanna-Neural">${text}</Say>`;
  const inmate = (text: string) => `<Say voice="Polly.Matthew-Neural">${text}</Say>`;
  const prompt = (k: number) =>
    `<Gather action="${url('accept', k)}" numDigits="1" timeout="6">${system('Hello. This is a collect call from Jordan Test, an inmate at Toronto South Detention Centre. This call is subject to monitoring and recording. To accept this call, press 1. To refuse this call, hang up.')}</Gather><Redirect>${url('silent', k)}</Redirect>`;
  const respond = (body: string) => c.body(texml(body), 200, { 'content-type': 'application/xml', 'cache-control': 'no-store' });

  // A short pause first: the answering side says hello before the system starts talking.
  if (step === 'start') return respond(`<Pause length="1"/>${prompt(1)}`);
  if (step === 'silent') return respond(n >= 3 ? `${system('This call was not accepted. Goodbye.')}<Hangup/>` : prompt(n + 1));
  if (digits !== '1') return respond(`${system('Invalid selection.')}${prompt(n)}`);
  return respond(
    `${system('Thank you. Your call has been accepted. You may begin speaking now.')}${inmate('Hi, it is Jordan Test at Toronto South. Please have my lawyer call my mom at 4 1 6, 5 5 5, 0 1 9 9. It is about my bail hearing on Friday.')}<Pause length="8"/>${inmate('Okay, thanks. Bye.')}<Hangup/>`,
  );
});

/**
 * `liberty` copies Liberty Mutual's speech-and-keypad menu (800-290-8711) as recorded on 2026-10-22:
 * the options play inside a Gather that takes speech or a key, give up 4 seconds after the last
 * option, and take any sound as a wrong answer. Two misses and it hangs up. Pressing 3 (a new policy)
 * reaches the person, which is the pass. Each request logs an `ivr probe` line with the key or speech
 * it got, so the log time against the voice worker's press_digits line shows how late a key arrives.
 */
ivrProbe.all('/probe/ivr/liberty', async (c) => {
  const form = c.req.method === 'POST' ? await c.req.parseBody() : {};
  const digits = typeof form.Digits === 'string' ? form.Digits : '';
  const heard = typeof form.SpeechResult === 'string' ? form.SpeechResult : '';
  const step = c.req.query('step') ?? 'start';
  const n = Number(c.req.query('n') ?? '1');
  console.log('ivr probe', JSON.stringify({ scenario: 'liberty', call: form.CallSid ?? null, step, n, digits, heard }));

  const url = (s: string, k: number) => new URL(`/probe/ivr/liberty?step=${s}&n=${k}`, c.req.url).toString().replace(/&/g, '&amp;');
  const ivr = (text: string) => `<Say voice="Polly.Joanna-Neural">${text}</Say>`;
  const OPTIONS = [
    'How can we help you today? You can say Manage Policy, or press 1. Claims, or press 2. Purchase a new policy, or press 3.',
    'Please say Existing Policy, or press 1. Claims, or press 2. Sales, or press 3.',
    'Please choose one of the following options. Press 1 for an existing policy. Press 2 for help with a claim. Press 3 to purchase or get a quote for a new policy.',
  ];
  const menu = (k: number, before = '') =>
    `${before ? ivr(before) : ''}<Gather input="dtmf speech" action="${url('choice', k)}" numDigits="1" timeout="4" speechTimeout="auto" language="en-US">${ivr(OPTIONS[Math.min(k, OPTIONS.length) - 1])}</Gather><Redirect>${url('silent', k)}</Redirect>`;
  const respond = (body: string) => c.body(texml(body), 200, { 'content-type': 'application/xml', 'cache-control': 'no-store' });
  const goodbye = `${ivr('Sorry, I still didn\'t get that. Please call us back later, or visit us online. Thanks for calling.')}<Hangup/>`;

  if (step === 'start') return respond(`${ivr('Thank you for calling Liberty Mutual Insurance. This call may be monitored and recorded.')}<Pause length="2"/>${menu(1)}`);
  if (step === 'silent') return respond(n >= 3 ? goodbye : menu(n + 1, n > 1 ? 'I didn\'t hear you.' : ''));
  if (digits === '3') return respond(`${ivr('All right, a new policy. Let me get you to someone.')}<Pause length="3"/><Say voice="Polly.Matthew-Neural">Thanks for calling Liberty Mutual, this is Rocky. How can I help?</Say><Pause length="20"/><Hangup/>`);
  if (digits === '1' || digits === '2') return respond(`${ivr('That line is closed in this test.')}<Hangup/>`);
  return respond(n >= 3 ? goodbye : menu(n + 1, 'I didn\'t catch that.'));
});

/**
 * `transfer` copies Bingo Wholesale's line as recorded on call_ed97qwi09r6dx1wk (2026-11-30), under
 * another store's name: a store-hours message ending "to speak with our customer service, press
 * eight", and behind 8 a transfer that rings, with no words, for well over a minute before anyone
 * picks up. That call reached its 3-minute limit 100s into the ringing. ?ring=N (on the app's URL)
 * sets the seconds of ringback, 120 by default. Getting Dana's answer about the pans is the pass.
 */
type TransferStep = 'start' | 'menu' | 'dana' | 'bye';

ivrProbe.all('/probe/ivr/transfer', async (c) => {
  const form = c.req.method === 'POST' ? await c.req.parseBody() : {};
  const digits = typeof form.Digits === 'string' ? form.Digits : '';
  const heard = typeof form.SpeechResult === 'string' ? form.SpeechResult : '';
  const step = (c.req.query('step') ?? 'start') as TransferStep;
  const n = Number(c.req.query('n') ?? '1');
  const silent = c.req.query('silent') === '1';
  console.log('ivr probe', JSON.stringify({ scenario: 'transfer', call: form.CallSid ?? null, step, n, digits, heard, silent }));

  const ring = Math.min(600, Math.max(30, Number(c.req.query('ring') ?? '120') || 120));
  const url = (s: TransferStep, k = 1, extra = '') => new URL(`/probe/ivr/transfer?step=${s}&n=${k}&ring=${ring}${extra}`, c.req.url).toString().replace(/&/g, '&amp;');
  const ivr = (text: string) => `<Say voice="Polly.Joanna-Neural">${text}</Say>`;
  const dana = (text: string) => `<Say voice="Polly.Ruth-Neural">${text}</Say>`;
  // US ringback, two seconds on and four off, 30s to a play.
  const ringback = `<Play loop="${Math.ceil(ring / 30)}">${new URL('/static/probe/ringback.mp3', c.req.url)}</Play>`;
  const turn = (s: TransferStep, line: string) =>
    `${line}<Gather input="speech" action="${url(s)}" language="en-US" speechTimeout="auto" timeout="8"></Gather><Redirect>${url(s, 1, '&silent=1')}</Redirect>`;
  const respond = (body: string) => c.body(texml(body), 200, { 'content-type': 'application/xml', 'cache-control': 'no-store' });
  const menu = (k: number, before = '') =>
    `${before ? ivr(before) : ''}<Gather action="${url('menu', k)}" numDigits="1" timeout="6">${ivr('Welcome to Brookside Wholesale, where our buying power is your profit. Our store hours are Sunday through Thursday, 10 AM to 10 PM, and Friday, 8 AM to 2 PM. You may also visit our website, brookside wholesale dot com, to see more of our services. To speak with our customer service, press eight. To repeat this message, press nine.')}</Gather><Redirect>${url('menu', k, '&silent=1')}</Redirect>`;

  if (step === 'start') return respond(menu(1));
  if (step === 'menu') {
    if (silent) return respond(n >= 3 ? `${ivr('Thank you for calling Brookside Wholesale. Goodbye.')}<Hangup/>` : menu(n + 1));
    if (digits === '8') return respond(`${ringback}${turn('dana', dana('Brookside customer service, this is Dana. How can I help you?'))}`);
    if (digits === '9') return respond(menu(n));
    return respond(menu(n, 'That is not a valid option.'));
  }
  if (step === 'dana' && silent) return respond(n >= 3 ? `${dana('I guess nobody is there. Bye.')}<Hangup/>` : turn('dana', dana('Hello? Are you there? How can I help?')).replace('step=dana&amp;n=1', `step=dana&amp;n=${n + 1}`));
  if (step === 'dana') return respond(turn('bye', dana('Yes, we have the nine inch aluminum pans in stock, in aisle twelve, three ninety nine for a pack of ten. Anything else?')));
  if (step === 'bye') return respond(`${dana('Okay, thanks for calling Brookside. Bye now.')}<Hangup/>`);
  return respond(menu(1));
});

/**
 * `costco` copies Costco Terrebonne's greeting as recorded on call_fmu3tfyie2qr0w8g (2026-11-28): a
 * bilingual "pour poursuivre en français, appuyez sur le 1. For English message, press two" that
 * loops every 7.5s and never pauses for more than 0.6s. Three of four calls to Quebec Costcos that
 * morning heard it loop for their whole two minutes and never pressed a key. Pressing 1 (or 2)
 * reaches an employee in that language who answers the question; getting the PlayStation answer is
 * the pass.
 */
type CostcoStep = 'start' | 'menu' | 'julie' | 'bye';

ivrProbe.all('/probe/ivr/costco', async (c) => {
  const form = c.req.method === 'POST' ? await c.req.parseBody() : {};
  const digits = typeof form.Digits === 'string' ? form.Digits : '';
  const heard = typeof form.SpeechResult === 'string' ? form.SpeechResult : '';
  const step = (c.req.query('step') ?? 'start') as CostcoStep;
  const n = Number(c.req.query('n') ?? '1');
  const silent = c.req.query('silent') === '1';
  // The key picks the employee's language; later steps carry it.
  const lang = step === 'menu' ? (digits === '2' ? 'en' : 'fr') : c.req.query('lang') === 'en' ? 'en' : 'fr';
  console.log('ivr probe', JSON.stringify({ scenario: 'costco', call: form.CallSid ?? null, step, n, digits, heard, silent, lang }));

  const url = (s: CostcoStep, k = 1, extra = '') => new URL(`/probe/ivr/costco?step=${s}&n=${k}&lang=${lang}${extra}`, c.req.url).toString().replace(/&/g, '&amp;');
  const fr = (text: string) => `<Say voice="Polly.Gabrielle-Neural">${text}</Say>`;
  const en = (text: string) => `<Say voice="Polly.Joanna-Neural">${text}</Say>`;
  const julie = (french: string, english: string) => (lang === 'fr' ? fr(french) : en(english));
  const respond = (body: string) => c.body(texml(body), 200, { 'content-type': 'application/xml', 'cache-control': 'no-store' });
  // One loop is about 7.5s; sixteen run two minutes, and then it starts over, as the real line does.
  const loop = `${fr("Merci d'appeler l'entrepôt Costco de Terrebonne. Pour poursuivre en français, appuyez sur le 1.")}${en('For English message, press two.')}`;
  const greeting = `<Gather action="${url('menu')}" numDigits="1" timeout="1">${loop.repeat(16)}</Gather><Redirect>${url('start')}</Redirect>`;
  const turn = (s: CostcoStep, line: string, k = 1) =>
    `${line}<Gather input="speech" action="${url(s)}" language="${lang === 'fr' ? 'fr-CA' : 'en-US'}" speechTimeout="auto" timeout="8"></Gather><Redirect>${url('julie', k, '&silent=1')}</Redirect>`;

  if (step === 'start') return respond(greeting);
  if (step === 'menu') return respond(digits === '1' || digits === '2' ? turn('julie', julie("Bonjour, entrepôt Costco de Terrebonne, Julie à l'appareil. Comment puis-je vous aider?", 'Costco Terrebonne, this is Julie. How can I help you?')) : greeting);
  if (step === 'julie' && silent) return respond(n >= 3 ? `${julie('Allô? Bon, au revoir.', 'Hello? Okay, bye.')}<Hangup/>` : turn('julie', julie('Allô? Vous êtes là?', 'Hello? Are you there?'), n + 1));
  if (step === 'julie')
    return respond(turn('bye', julie("Oui, il nous en reste trois en magasin, l'édition standard, à cinq cent quarante-neuf dollars. Autre chose?", 'Yes, we have three in stock, the standard edition, at five hundred forty nine dollars. Anything else?')));
  if (step === 'bye') return respond(`${julie('Parfait, bonne journée!', 'Great, have a good day!')}<Hangup/>`);
  return respond(greeting);
});

/**
 * `collections` copies the Central Collection Unit's line as it answered call_yxsbo2wdmpee1i9d
 * (2026-12-01) after its hold: a queue message, then an agent who greets and waits ("Good morning,
 * thanks for calling Central Collection Unit. My name is Missy.", then "Caller, are you there?").
 * That call's user had asked to be rung in once a live agent answered, and joined to an agent who
 * hadn't been told who he was or what the call was about. Missy only greets and waits here, so
 * whatever our caller tells her before the user joins is in its transcript.
 */
type CollectionsStep = 'start' | 'missy';

ivrProbe.all('/probe/ivr/collections', async (c) => {
  const form = c.req.method === 'POST' ? await c.req.parseBody() : {};
  const heard = typeof form.SpeechResult === 'string' ? form.SpeechResult : '';
  const step = (c.req.query('step') ?? 'start') as CollectionsStep;
  const n = Number(c.req.query('n') ?? '1');
  console.log('ivr probe', JSON.stringify({ scenario: 'collections', call: form.CallSid ?? null, step, n, heard }));

  const url = (s: CollectionsStep, k = 1) => new URL(`/probe/ivr/collections?step=${s}&n=${k}`, c.req.url).toString().replace(/&/g, '&amp;');
  const queue = (text: string) => `<Say voice="Polly.Joanna-Neural">${text}</Say>`;
  const missy = (text: string) => `<Say voice="Polly.Ruth-Neural">${text}</Say>`;
  const respond = (body: string) => c.body(texml(body), 200, { 'content-type': 'application/xml', 'cache-control': 'no-store' });
  const turn = (line: string, k: number) => `${line}<Gather input="speech" action="${url('missy', k)}" language="en-US" speechTimeout="auto" timeout="10"></Gather><Redirect>${url('missy', k)}</Redirect>`;

  if (step === 'start')
    return respond(
      `${queue('All of our agents are assisting other callers. Please remain on the line and your call will be answered in the order it was received.')}<Pause length="12"/>${turn(missy('Good morning, thanks for calling Central Collection Unit. My name is Missy.'), 1)}`,
    );
  // She answers whatever she hears with a short prompt and keeps waiting, up to two minutes.
  if (n >= 8) return respond(`${missy('Okay, I will let you go. Goodbye.')}<Hangup/>`);
  return respond(turn(missy(heard ? 'Okay.' : n === 1 ? 'Caller, are you there?' : 'Mm-hmm.'), n + 1));
});
