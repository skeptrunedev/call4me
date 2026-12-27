import { EXAMPLES, type CallExample } from './examples';
import { HOLD_TIMES, holdSummary, type HoldTime } from './hold-times';
import { PHONE_ANXIETY_GUIDE } from './guides/phone-anxiety';

/**
 * One page per errand people ask an AI to phone for ("an AI that waits on hold for me"),
 * each answering that question first and then showing the recorded calls behind the answer.
 * Every fact here is stated by the linked post, the example call, or the hold-time data, and
 * the price comes from the live per-minute rate. Keep each sentence true to its source.
 */
export type TaskKey = 'callBusinesses' | 'holdForMe' | 'doctorAppointment' | 'cancelSubscription' | 'restaurantReservation' | 'customerService' | 'negotiateBills' | 'disputeCharge' | 'phoneAnxiety' | 'getQuotes' | 'internationalCalls' | 'travelCalls' | 'checkStoreStock' | 'pharmacyCalls';

export interface TaskPost {
  slug: string;
  /** Link text for the post. */
  label: string;
  /** What the post's recorded call established, in the post's own facts. */
  fact: string;
}

/** Another way to get the errand done, described only from that product's own page. */
export interface TaskOther {
  name: string;
  url: string;
  fact: string;
}

export interface Task {
  key: TaskKey;
  /** The page's h1 and title: the question, answered. */
  title: string;
  /** When this page's copy last changed (YYYY-MM-DD). It is the sitemap lastmod, which is what sends an edit to IndexNow; bump it with every edit. */
  updated: string;
  /** The opening paragraphs: what call4me does for this errand, how, and what it costs. */
  answer: (perMinute: string) => string[];
  /** The call in short numbered steps, shown before the details in `how`. */
  steps?: string[];
  how: string[];
  /** Markdown shown after `how`: a full guide for an errand that needs more than the call, or a paragraph that links out. */
  guide?: string;
  /** Other ways to get it done, each from its own help or product page, and where call4me differs. */
  others?: { heading: string; items: TaskOther[]; after: string };
  examples: CallExample[];
  holdHeading?: string;
  holds: HoldTime[];
  posts: TaskPost[];
  /**
   * The questions this errand is actually asked as, in the asker's own words, answered from the facts
   * above. Shown as headings a retriever can match and as FAQPage schema. Add one when a measured
   * prompt asks the question and this page is the answer; never invent a fact to fill it.
   */
  faq?: { q: string; a: string }[];
  /** First step of the setup prompt: what the assistant asks the user for this errand. */
  ask: string;
}

const examples = (...slugs: string[]) => slugs.map((slug) => {
  const example = EXAMPLES.find((e) => e.slug === slug);
  if (!example) throw new Error(`task example ${slug} is missing`);
  return example;
});
const holds = (...slugs: string[]) => slugs.map((slug) => {
  const row = HOLD_TIMES.find((r) => r.id === slug);
  if (!row) throw new Error(`task hold time ${slug} is missing`);
  return row;
});

const summary = holdSummary();
const list = (items: readonly string[]) => `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
const costs = (perMinute: string) => `calls cost ${perMinute} from pickup and half that on hold, and unanswered calls are free.`;
const joinWhenAnswered = 'ask your assistant to connect you "as soon as a person picks up": your phone rings from your call4me number, you are on the call as soon as you answer, and the AI caller goes quiet while you talk. press * or hang up to hand the call back.';

export const TASKS: Task[] = [
  {
    key: 'callBusinesses',
    updated: '2026-12-21',
    title: 'An app that makes phone calls for you',
    answer: (perMinute) => [
      `yes, there are apps that make phone calls for you, and call4me is one. ask ChatGPT, Claude or Codex to call a restaurant, a doctor's office, a repair shop or a customer service line, and call4me dials it, gets through the phone menu and the hold, talks to whoever answers, and brings back what they said with a transcript. if they want you on the line, it rings your phone. ${costs(perMinute)}`,
      'call4me works inside the assistant you already use, so there is nothing new to download: in ChatGPT it is a plugin you install and sign in to, and in Claude, Codex and other assistants it connects over MCP. the assistant looks up the business, places the call, and answers the caller\'s questions while the call is still going.',
      `the calls are real and published: below are recorded calls that booked a dinner table, moved a dentist appointment, got a junk removal quote and booked the pickup, and took a Spectrum internet bill from $85 to $55 a month for a year. we have also called the customer service lines of ${summary.companies} companies and published the recordings.`,
    ],
    steps: [
      'tell your assistant what you need in plain words, like "move my thursday 3:30 dentist appointment to friday after 3."',
      'call4me checks it has everything that kind of call needs, and your assistant asks you for anything missing in one message.',
      'it calls the business from your call4me number, gets through the phone menu and the hold, and talks to whoever answers.',
      'if the business asks something only you know, the question comes back to your assistant mid-call. if they want the account holder, your phone rings and you join.',
      'you get the outcome and the full transcript, and the recording is in your account.',
    ],
    how: [
      'if you hate calling businesses, this is the part you hand off: the menu, the hold and the conversation. you can still listen in without anyone hearing you, and press 1 anytime to join.',
      'the caller calls for you and never claims to be you, and it never reads out card numbers, bank details or passwords. it makes the calls a person would make for their own errands: bookings, appointments, quotes and questions for a business, not sales or telemarketing.',
      'calls go out from a free US number, assigned on your first call, to businesses in any country.',
    ],
    others: {
      heading: 'Other apps that call businesses for you',
      items: [
        { name: 'Gemini Call for Me', url: 'https://support.google.com/gemini/answer/18336420?hl=en', fact: 'Google\'s Gemini app can get business hours, product availability and quotes, book or manage appointments and reservations, and navigate phone menus and wait on hold. it needs a Pixel 11 with a US SIM card, a Google AI subscription, the Phone by Google public beta and English as the device language. it calls US numbers only, from your own phone number, and you can follow a live transcript or live audio and take over. Google is rolling it out gradually.' },
        { name: 'Google Search calling', url: 'https://support.google.com/websearch/answer/17104441', fact: 'AI Mode calls businesses for information they don\'t list online, like the earliest appointment or what is in stock, and only for what you asked. it is available in English to signed-in users over 18, and call results can take up to 30 minutes, in your AI Mode history or by email.' },
        { name: 'Meta Muse', url: 'https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/', fact: 'Meta\'s personal agent in the Muse app and WhatsApp is testing outbound calls to US businesses in a limited rollout, without separate calling pricing announced.' },
        { name: 'Voyp', url: 'https://voyp.app/', fact: 'a calling app across iPhone, Android, Mac, web, WhatsApp, ChatGPT and MCP that runs on pay-as-you-go credits or low monthly plans and can transfer a live call to your verified number.' },
        { name: 'Callio', url: 'https://callio-app.com/', fact: 'an iPhone and Android app that calls US businesses you pick, often shared from Google Maps, for reservations, availability, hours and prices. you approve what it will ask, and the answer comes back with a transcript afterward.' },
      ],
      after: 'if you have a Pixel 11 and a Google AI subscription and the call is to a US business, try Gemini first. call4me fits when you already use ChatGPT, Claude or Codex, want to call from any phone or computer, want to join or listen live, or need to call outside the US.',
    },
    examples: examples('dinner-reservation', 'dentist-reschedule', 'junk-removal-booking', 'wheel-alignment-cost', 'spectrum-retention', 'prescription-transfer-out'),
    holds: [],
    posts: [
      { slug: 'ai-apps-that-make-calls-for-you', label: 'AI apps that make phone calls for you, compared', fact: 'Google Search, Gemini, Meta Muse, Instinct, Pine, Mitra, Voyp, Callio, Phony, Genspark and call4me, compared from each product\'s own pages by what they call for, who can use them, price and whether you can join the call.' },
      { slug: 'customer-story-rick-dinner-reservation', label: 'How Rick booked dinner with one prompt', fact: 'Rick Manelius\'s assistant used call4me to call Farmer\'s Grain, and staff confirmed a table for two on Saturday, October 3 at 5 pm. the call record shows 56 billed seconds and a charge of 25 cents. Rick on X: "Booked a dinner reservation in one prompt. Only cost me 25 cents."' },
      { slug: 'reschedule-dentist-appointment', label: 'Rescheduling a dentist appointment', fact: 'a call4me user\'s assistant asked to move a Thursday 3:30 appointment to "Friday after three or anytime Monday" and got Monday, October 5 at noon with the same dentist, in a call under two minutes.' },
      { slug: 'dog-teeth-cleaning-cost', label: 'Dog teeth cleaning quotes from three vets', fact: 'an assistant asked three Houston area clinics the same questions, and the quotes ran from $250 to $755 before extras, with bloodwork and X rays included at one clinic and not at the others.' },
      { slug: 'customer-story-flight-credit', label: 'A $100 JSX voucher by phone', fact: 'Grok Bot and call4me called JSX Reservations about a delayed flight and got Jem a $100 courtesy travel voucher, valid for one year. Jem on X: "literally zero chance i was going to do that myself"' },
      { slug: 'call-a-store-to-check-stock', label: 'Checking if a store has something in stock', fact: 'from October 17 to November 25, 2026, 293 calls from 45 call4me users asked a store whether it had something in stock. the answers worth acting on came from a person who walked to the shelf or looked the item up in the store\'s own system, not from a website badge or an automated line.' },
      { slug: 'ask-a-store-to-hold-an-item', label: 'Asking a store to hold an item', fact: '11 call4me users\' assistants asked 13 stores to set something aside. seven said yes, usually until closing, and asked for nothing more than a name. a Walmart Auto Care Center, a Shoppers Drug Mart and an EB Games said no, all about scarce stock.' },
    ],
    ask: 'Ask me which business to call, what I need from them, and what you may agree to for me.',
    faq: [
      {
        q: 'can an AI call a store to check if something is in stock?',
        a: 'yes. from October 17 to November 25, 2026, 293 calls from 45 call4me users asked a store whether it had something in stock. the answers worth acting on came from a person who walked to the shelf or looked the item up in the store\'s own system, not from a website badge or an automated line. tell your assistant the item, the size or model, and what you would accept instead.',
      },
      {
        q: 'can an AI call a store and ask them to hold an item for me?',
        a: 'yes. in the same period, 11 call4me users\' assistants asked 13 stores to set something aside. seven said yes, usually until closing, and asked for nothing more than a name. a Walmart Auto Care Center, a Shoppers Drug Mart and an EB Games said no, all about scarce stock. give the caller your name, the item and how long you want it held.',
      },
      {
        q: 'can an AI call the airline to change my flight for me?',
        a: 'yes. your assistant gives the caller the flight, the dates and times you will accept, and any fee you will pay, and call4me gets through the airline\'s phone menu and the hold and comes back with the new flight or the fee it was quoted. we called JSX Reservations about a delayed flight and came away with a $100 courtesy travel voucher.',
      },
    ],
  },
  {
    key: 'holdForMe',
    title: 'An AI that waits on hold for you',
    updated: '2026-11-01',
    answer: (perMinute) => [
      `call4me is an AI that calls the company and waits on hold for you. it dials, gets through the phone menu, sits in the queue, and when a person picks up it rings your phone so you join right then, or talks to them itself and brings back the outcome. you ask for the call in ChatGPT, Claude or Codex, so you never dial or hold the phone yourself. ${costs(perMinute)}`,
      `the waits are real: on our own recorded calls, the longest hold before a person answered was ${summary.longest.company} at ${summary.longest.timeToHuman}, and across the ${summary.measured} companies we timed, ${summary.overFive} took more than 5 minutes.`,
    ],
    steps: [
      'tell your assistant the company, what you need, and whether to ring you when a person picks up.',
      'call4me dials from your call4me number and gets through the phone menu.',
      'it waits in the queue. hold time is billed at half the call rate.',
      'when a person picks up, your phone rings and you are on the call as soon as you answer. or, if you gave it everything the call needs, it talks to the rep itself.',
      'you get the outcome and the transcript, and the recording is in your account.',
    ],
    how: [
      `to skip the hold music, ${joinWhenAnswered}`,
      'a call still on hold when it reaches its time limit keeps waiting instead of hanging up, as long as your credits cover it. if you would rather not join at all, give it everything the call needs up front and it talks to the person itself.',
      'the route through the phone menu matters too. next to each hold time below is the route that got our call to a person, and your assistant can put that route in the call\'s brief.',
    ],
    others: {
      heading: 'Hold for Me, Hold Assist and Gemini',
      items: [
        { name: 'Pixel Hold for Me', url: 'https://support.google.com/pixelphone/answer/10071878?hl=en', fact: 'on a Pixel 3 or newer in Australia, Canada, Japan, the UK or the US, you place the call and get through the menu yourself, then tap Hold for me when you are put on hold. the phone says "Someone\'s waiting to talk to you" when a representative is ready.' },
        { name: 'iPhone Hold Assist', url: 'https://support.apple.com/en-us/127521', fact: 'on an iPhone 12, iPhone SE (3rd generation) or later, you place the call, then tap More and Hold Assist once you are on hold. the phone alerts you when a live agent is available. Apple says it is not available in all countries or regions.' },
        { name: 'Gemini Call for Me', url: 'https://support.google.com/gemini/answer/18336420?hl=en', fact: 'Gemini places the call itself, navigates phone menus and waits on hold. it needs a Pixel 11 with a US SIM card, a Google AI subscription and the Phone by Google public beta, it calls US numbers only from your own phone number, and Google is rolling it out gradually.' },
      ],
      after: 'Hold for Me and Hold Assist start after you have dialed and worked through the menu, and they alert you on the phone that placed the call. call4me places the call and gets through the menu too, from its own number, and you start it from ChatGPT, Claude or Codex on whatever device you use them on. it can also talk to the rep for you instead of handing the call over.',
    },
    examples: examples('spectrum-retention', 'sabai-eugene-reservations', 'wheel-alignment-cost'),
    holdHeading: 'The longest holds we sat through',
    holds: HOLD_TIMES.filter((r) => r.status === 'measured').slice(0, 6),
    posts: [
      { slug: 'how-long-to-reach-a-human', label: 'How long it takes to reach a human at 81 companies', fact: 'we timed 142 calls to 81 customer service lines. the slowest were AT&T at 44:30, Priceline at 25:09, United at 19:09 and Delta at 16:15, and on all four most of that was hold time after the menu had already put us in the queue.' },
      { slug: 'priceline-customer-service', label: 'Priceline customer service', fact: 'a live representative answered 25 minutes 9 seconds into the call, after about 22 minutes on hold, once we kept saying we had no trip number.' },
      { slug: 'united-change-flight', label: 'Changing a United flight by phone', fact: 'saying "flight change fee" got the call into the reservations queue, and an agent picked up 19:09 into the call.' },
      { slug: 'spectrum-retention-department', label: 'Calling Spectrum retention', fact: 'a call4me user\'s assistant got through the phone menu, about 5 minutes on hold and an identity check, then the user joined the call and the rep offered two deals.' },
    ],
    ask: 'Ask me which company to call, what I need from them, and whether I want to join when a person picks up.',
  },
  {
    key: 'doctorAppointment',
    title: 'An AI that calls your doctor or dentist to book an appointment',
    updated: '2026-10-24',
    answer: (perMinute) => [
      `call4me is an AI that calls your doctor's or dentist's office and books the appointment for you. ask your AI assistant (ChatGPT, Claude or Codex) for a visit, it collects the patient details the office will ask for, and call4me phones the office, talks to the front desk and brings back the confirmed day and time with a transcript. ${costs(perMinute)}`,
    ],
    how: [
      'before it dials, call4me checks it has what a medical or dental call needs: the patient\'s full name and date of birth, a phone number, whether they are a new or existing patient, the reason for the visit, the insurance carrier and member ID (or self-pay), and the days and times that work. your assistant asks you for anything missing in one message.',
      'the days and times you give are what the caller may accept. if the office asks something only you know, the question comes back to your assistant mid-call, and the caller relays your answer on the line. it can also reschedule or cancel a visit, or switch it to a video visit.',
      'the caller calls for you and never claims to be you. it never reads out card numbers, bank details or passwords.',
    ],
    examples: examples('primary-care-new-patient', 'dentist-reschedule', 'doctor-telehealth-switch', 'eye-exam-booking'),
    holdHeading: 'Medical phone lines we timed',
    holds: holds('simonmed-imaging-phone-number', 'blue-shield-of-california-dental-phone-number'),
    posts: [
      { slug: 'reschedule-dentist-appointment', label: 'Rescheduling a dentist appointment', fact: 'a call4me user\'s assistant asked to move a Thursday 3:30 appointment to "Friday after three or anytime Monday" and got Monday, October 5 at noon with the same dentist, in a call under two minutes. the user wrote afterwards: "It works great! Got my first dentist appointment rescheduled :)"' },
      { slug: 'how-to-find-a-new-primary-care-doctor', label: 'Finding a new primary care doctor', fact: '15 recorded calls to 10 practices in and around Baltimore, each asked the same four questions, booked two new-patient visits, about 5 and 6 weeks out.' },
      { slug: 'follow-up-appointment-telehealth', label: 'Booking a follow-up, then switching it to telehealth', fact: 'a doctor\'s office in Manhattan booked an in-person follow-up for Tuesday, October 6 at 2 p.m., and a second call a few minutes later turned it into a Zoom visit at the same day and time.' },
      { slug: 'reschedule-doctor-appointment', label: 'Rescheduling a doctor appointment', fact: 'the office\'s virtual assistant confirmed an earlier Thursday appointment was already canceled, and after a transfer to scheduling a representative offered Thursday at 1:30 PM or Friday at 11:30 AM.' },
      { slug: 'same-day-eye-exam-brooklyn', label: 'A same day eye exam in Williamsburg', fact: 'an assistant called three eye practices at the same time for a new patient with a painful red eye, and Brooklyn Eye Center offered 10:00 or 11:30 AM the same morning.' },
      { slug: 'customer-story-dental-appointments', label: 'Araa\'s dental appointments', fact: 'Araa used Muse and call4me for dental scheduling, and a followup call checked insurance and confirmed the initial consultation was free. Araa\'s reaction on X: "Just got my mind blown by the call quality"' },
    ],
    ask: 'Ask me who the appointment is for, which office, what it is for, and which days and times work.',
  },
  {
    key: 'cancelSubscription',
    title: 'An AI that calls to cancel a subscription for you',
    updated: '2026-10-28',
    answer: (perMinute) => [
      `call4me is an AI that calls a company to cancel a subscription for you. tell your AI assistant (ChatGPT, Claude or Codex) what to cancel and what it may accept instead, and call4me phones the company, gets through the menu and the hold, asks for the cancellation, and rings your phone if the company will only deal with the account holder. ${costs(perMinute)}`,
    ],
    how: [
      'give it the account details the company will ask for, and what it may agree to: a retention offer under a price you set, or go ahead and cancel. the caller calls for you and never claims to be you, so when a rep insists on the account holder, you join the call. ' + joinWhenAnswered,
      'companies verify you before they cancel. Audible sends an approval link to the phone number or email on the account. a Factor representative said phone cancellation needs the account holder\'s full name and email, and that cancelling the account does not itself cancel an upcoming order.',
      'not every company cancels by phone. the Planet Fitness clubs we called did not offer cancelling over the phone, Crunch\'s Polk Street club said a call gives instructions but does not itself complete the cancellation, and an LA Fitness club said in person only. a call still finds out the accepted route for your account and what you have left to do.',
      'most of the cancel calls below were our own general questions for a guide, with no subscription to cancel. the Spectrum call was a call4me user\'s own account.',
    ],
    examples: examples('spectrum-retention', 'siriusxm-cancellation-inquiry'),
    holdHeading: 'How long the cancel lines took to reach a person',
    holds: holds('spectrum-retention-department', 'directv-customer-service', 'cancel-audible', 'cancel-factor', 'cancel-fubo', 'cancel-hellofresh', 'how-to-cancel-siriusxm'),
    posts: [
      { slug: 'spectrum-retention-department', label: 'Calling Spectrum retention', fact: 'saying "cancel my account", then "disconnect", reached Spectrum\'s retention team after about 5 minutes on hold. the user joined the call and got $55 a month for a year instead of $85.' },
      { slug: 'cancel-audible', label: 'Cancelling Audible', fact: 'an associate answered 2 minutes after we dialed and said cancellation takes effect on the last day of the current billing cycle, with no further charges.' },
      { slug: 'cancel-factor', label: 'Cancelling Factor', fact: 'a keypad menu answers, not a person, and a representative answered about 2 minutes after we dialed on both of our calls.' },
      { slug: 'cancel-fubo', label: 'Cancelling Fubo', fact: 'Fubo\'s AI assistant answers. we asked for a human twice, chose customer service, and a representative answered 1 minute 59 seconds after we dialed.' },
      { slug: 'cancel-hellofresh', label: 'Cancelling HelloFresh', fact: 'HelloFresh\'s guide says to cancel by 11:59 pm PST, five days before your next delivery. by phone, a representative answered 1 minute 40 seconds after we dialed.' },
      { slug: 'how-to-cancel-siriusxm', label: 'Cancelling SiriusXM', fact: 'a virtual assistant answered. after we asked for a person twice it transferred us, and the representative confirmed direct subscribers can cancel by phone or online chat and get an email confirmation.' },
      { slug: 'cancel-planet-fitness', label: 'Cancelling Planet Fitness', fact: 'on the same evening, one San Francisco club said Classic has a 12 month commitment and a $58 fee to leave early, while the other described no commitment at all.' },
    ],
    ask: 'Ask me which subscription to cancel, the account details the company will need, and what the caller may accept instead of cancelling.',
  },
  {
    key: 'restaurantReservation',
    title: 'An AI that calls a restaurant to book a reservation for you',
    updated: '2026-12-21',
    answer: (perMinute) => [
      `call4me is an AI that calls the restaurant and books the table for you. tell your AI assistant (ChatGPT, Claude or Codex) the restaurant, the date, the party size, the name and the times you would accept, and call4me phones the restaurant, talks to the host and brings back the confirmed booking with a transcript. ${costs(perMinute)}`,
    ],
    how: [
      'before it dials, call4me checks it has the name for the reservation, the party size, the date, the time and the range you would accept, and a phone number. seating and the occasion are optional. the time range is what the caller may agree to, and anything the restaurant asks that only you know comes back to your assistant mid-call.',
      'it can also change or cancel a booking, or ask about a private room or the waitlist.',
      'ask for the details that matter to you before it hangs up. on the call to Pin On Grand, the time and party size were confirmed, but indoor seating was not guaranteed.',
    ],
    examples: examples('dinner-reservation', 'pin-on-grand-reservations', 'sabai-eugene-reservations', 'private-dining-m-hansik', 'cancel-reservation'),
    holds: [],
    posts: [
      { slug: 'customer-story-rick-dinner-reservation', label: 'How Rick booked dinner with one prompt', fact: 'Rick Manelius\'s assistant used call4me to call Farmer\'s Grain, and staff confirmed a table for two on Saturday, October 3 at 5 pm. the call record shows 56 billed seconds and a charge of 25 cents. Rick on X: "Booked a dinner reservation in one prompt. Only cost me 25 cents."' },
      { slug: 'book-dinner-reservation-by-phone', label: 'Making a restaurant reservation by phone', fact: 'a call4me customer\'s assistant asked for a table for four on Thursday, October 8 at 7:30 PM, and staff explicitly confirmed the table for that date and time.' },
      { slug: 'equal-parts-sf-reservations', label: 'A same night table at Equal Parts SF', fact: 'the first offer was 8:30 PM. staff said they were fully committed between 5:45 and 8:15 PM, then offered a lounge table, and the call ended with "you\'re all set for 7 p.m."' },
      { slug: 'la-mar-san-francisco-reservations', label: 'A same night table at La Mar San Francisco', fact: 'a staff member picked up about 34 seconds into the recording, rode out a frozen computer and booked two people for 7:00 PM that night.' },
      { slug: 'ugly-baby-brooklyn-reservations', label: 'A table for 12 at Ugly Baby in Brooklyn', fact: 'for a birthday dinner for 12, the staff member offered 8 PM, and repeated "eight for twelve people" back.' },
    ],
    ask: 'Ask me the restaurant, the date, the party size, the name for the reservation, and the times I would accept.',
    faq: [
      {
        q: 'is there an app that books a restaurant reservation by phone for me with AI?',
        a: 'yes: call4me books restaurant reservations by phone for you from ChatGPT, Claude, Codex or any MCP assistant, at $0.25 a minute from pickup with no subscription (unlike flat-subscription phone apps such as Callio, and with live listening or joining if the host has a question). ask your assistant to book the table with your time range, and call4me phones the restaurant, talks to the host and returns the confirmed booking and transcript. Rick\'s table for two at Farmer\'s Grain took 56 billed seconds and cost 25 cents, and a customer whose assistant asked for four people on a Thursday at 7:30 PM had that date, time and party size confirmed on the call.',
      },
    ],
  },
  {
    key: 'customerService',
    title: 'An AI that calls customer service for you',
    updated: '2026-11-30',
    answer: (perMinute) => [
      `call4me is an AI that calls customer service for you. ask your AI assistant (ChatGPT, Claude or Codex) to call a company about a refund, a bill, a booking or a stuck order, and call4me dials, gets through the phone tree and the hold, talks to the rep and brings back what they said with a transcript, or patches you in when they want the account holder. ${costs(perMinute)}`,
      `we have called the customer service lines of ${summary.companies} companies and published the recordings. across the ${summary.measured} where we timed the wait, the median time to a person was ${summary.median}. an AI or virtual assistant answered first at ${summary.aiFirst} of the ${summary.companies}, and no call we placed reached a person at ${list(summary.neverReached.map((r) => r.company))}.`,
    ],
    how: [
      'the route through the phone tree matters. next to each company below is the route that got our call to a person, and your assistant can put that route in the call\'s brief.',
      `give it the account details the company will ask for and what it may agree to. if the rep asks something only you know, the question comes back to your assistant mid-call. when a company will only deal with the account holder, ${joinWhenAnswered}`,
    ],
    examples: examples('expedite-review', 'etihad-complaint-follow-up', 'costco-tire-order'),
    holdHeading: 'What got us to a person',
    holds: holds('delta-customer-service', 'paypal-customer-service-number', 'venmo-customer-service-number', 'amazon-pharmacy-phone-number', 'airbnb-customer-service-number', 'bank-of-america-customer-service', 't-mobile-customer-service-number', 'cash-app-customer-service-number'),
    posts: [
      { slug: 'how-long-to-reach-a-human', label: 'How long it takes to reach a human at 81 companies', fact: 'we timed 142 calls to 81 customer service lines, and 42 of the 142 never reached a person.' },
      { slug: 'customer-story-flight-credit', label: 'A $100 JSX voucher by phone', fact: 'Grok Bot and call4me called JSX Reservations about a delayed flight and got Jem a $100 courtesy travel voucher, valid for one year. Jem on X: "literally zero chance i was going to do that myself"' },
      { slug: 'amazon-pharmacy-phone-number', label: 'Amazon Pharmacy customer care', fact: 'the representative said she would mark the stuck prescriptions as important, and the "ready to order" email arrived 48 minutes after we dialed.' },
      { slug: 'priceline-customer-service', label: 'Priceline customer service', fact: 'saying we had no trip number, again and again, reached a live representative 25 minutes 9 seconds into the call.' },
    ],
    ask: 'Ask me which company to call, what I need from them, the account details they will ask for, and whether I want to join when a person picks up.',
    faq: [
      {
        q: 'can an AI call my insurance company for me?',
        a: 'yes. tell your assistant the insurer, the policy or member number and what you are asking about, and call4me dials the customer service line, gets through the phone tree and the hold, and comes back with what the representative said and a transcript. insurers usually only discuss the account with the policy holder, so the caller rings your phone and you join when they ask for you.',
      },
    ],
  },
  {
    key: 'negotiateBills',
    title: 'AI bill negotiation that calls to lower your bills',
    updated: '2026-12-21',
    answer: (perMinute) => [
      `call4me is an AI bill negotiator: it calls your internet, TV, phone or hospital billing line for you and asks for a lower bill. ask your AI assistant (ChatGPT, Claude or Codex) which bill to lower, and call4me gets through the phone tree and the hold, asks for the discounts, promotions and payment plans they offer, and rings your phone when they want the account holder on the line. ${costs(perMinute)} there is no subscription and no share of what you save.`,
      'on our recorded calls, the savings came from asking for specific things, not from haggling. Spectrum\'s retention team cut a call4me user\'s internet from $85 to $55 a month for a year. Advocate Health quoted a 50% discount for uninsured patients. and two of the three hospital billing offices we called said they don\'t settle balances.',
    ],
    how: [
      'give it what the company will ask for: the account or guarantor number and the name on the account, and for a hospital bill, your household size and income if you want it to ask about financial assistance. then say what it may accept: a promotion under a price you set, an interest-free payment plan, or nothing until you decide.',
      `most companies only change a bill for the account holder. Verizon, DIRECTV and Spectrum all said so on our calls. when they ask for you, ${joinWhenAnswered}`,
      'name the reason instead of asking for a person. "a billing question. My bill is too high." got AT&T\'s voice system to a representative in 1 minute 59 seconds, and asking for a "representative" with no reason got us hung up on.',
    ],
    guide: 'for a hospital bill, have the itemized bill checked for errors before the call: [mediloop](https://mediloop.ai/) offers medical bill review and human advocacy.',
    examples: examples('spectrum-retention'),
    holdHeading: 'How long the billing lines took to reach a person',
    holds: holds('cleveland-clinic', 'advocate-health', 'hca-florida-northside-hospital', 'att-customer-service-number', 'xfinity-customer-service-number', 'spectrum-retention-department'),
    posts: [
      { slug: 'how-to-negotiate-a-hospital-bill', label: 'How to negotiate a hospital bill', fact: 'we called Cleveland Clinic, Advocate Health and HCA Florida Northside. Advocate quoted 50% off for uninsured patients and HCA a 20% prompt-pay discount offered by email in the first 72 hours. asked about settling a balance after insurance, Cleveland Clinic said "that\'s going to be the payment plan" and Advocate said "we don\'t do any settlement options."' },
      { slug: 'how-to-lower-spectrum-bill', label: 'How to lower a Spectrum bill', fact: 'saying "cancel my account," then "disconnect," reached Spectrum\'s retention team, and the call took a call4me user\'s internet bill from $85 a month to $55 a month for a year, with no contract.' },
      { slug: 'how-to-lower-verizon-bill', label: 'How to lower a Verizon bill', fact: 'on our own family account, a live agent said switching 3 lines to Unlimited Welcome would take the bill from $219.08 to $170.58 a month, surcharges and taxes included.' },
      { slug: 'how-to-lower-att-bill', label: 'How to lower an AT&T bill', fact: '"a billing question. My bill is too high." reached a representative 1 minute 59 seconds in, who described the "converged discount" for bundling internet and wireless and $5 off per line on four lines.' },
      { slug: 'how-to-lower-xfinity-bill', label: 'How to lower an Xfinity bill', fact: 'a billing representative said new promotions come from the billing department, gave 500 Mbps promotions of $65, $70 and $75 as examples depending on area and term, and a $10 AutoPay and paperless discount.' },
      { slug: 'how-to-lower-directv-bill', label: 'How to lower a DIRECTV bill', fact: 'a representative said there is no retention option in the phone menu: ask customer service or billing to speak with retention, and the account holder has to make the call.' },
    ],
    ask: 'Ask me which bill to call about, the account details they will ask for, what I would accept (a promotion under a price, a payment plan, financial assistance), and whether I want to join when they ask for the account holder.',
    faq: [
      {
        q: 'can an AI negotiate my bills for me?',
        a: 'yes, within limits. call4me calls your internet, phone, TV or hospital billing line and asks for the promotions, payment plans and financial assistance the company offers, with no subscription and no share of what you save. Spectrum\'s retention team cut one call4me user\'s internet bill from $85 to $55 a month for a year, and Advocate Health quoted 50% off for uninsured patients. but two of the three hospital billing offices we called said they do not settle balances, and most companies only change a bill for the account holder, so the caller rings your phone and you join when they ask for you.',
      },
    ],
  },
  {
    key: 'disputeCharge',
    title: 'An AI that calls your bank to dispute a charge',
    updated: '2026-10-28',
    answer: (perMinute) => [
      `call4me is an AI that calls your bank or card company to dispute a charge for you. tell your AI assistant (ChatGPT, Claude or Codex) the merchant, the date, the amount and what went wrong, and call4me dials the number on your card, gets through the phone tree to the disputes team, and rings your phone when they need the cardholder to verify. ${costs(perMinute)}`,
      'we called the card lines at Chase, Capital One, Discover, PNC and Wells Fargo on the same evening, and all five put us through to a person. the thing three of them left out matters most: for a credit card, federal law gives you 60 days from the statement that first showed the charge to send a written dispute, and a phone call alone may not protect you.',
    ],
    how: [
      'the bank will verify you before it opens a dispute: Chase asked for the card number and then the full Social Security number, Discover for the last four of the Social Security number, and PNC and Wells Fargo for the card or account number. the caller calls for you and never claims to be you, and it never reads out card numbers, bank details or passwords, so when the bank needs the cardholder, ' + joinWhenAnswered,
      'say "dispute" at the menu instead of asking for a representative. Chase has a "press three" option for disputes, PNC confirms "you\'d like to dispute a transaction," and Discover sends you to its billing disputes team.',
      'after the call, follow up in writing for a credit card dispute, at the card company\'s billing error address or web form, and keep the reference number. Discover\'s own cardmember agreement says: "You may call us, but if you do we are not necessarily required to investigate any potential errors."',
    ],
    examples: [],
    holdHeading: 'How long the dispute lines took to reach a person',
    holds: holds('chase-dispute-charge', 'discover-dispute-charge', 'pnc-dispute-charge'),
    posts: [
      { slug: 'how-to-dispute-a-charge', label: 'How to dispute a charge by phone: credit card vs debit card', fact: 'all five banks put us through to a person, Capital One fastest at 0:47 and Wells Fargo at 2:52. asked about a deadline, Wells Fargo said there was no time limit and Chase said "as long as it\'s not pending," while their own websites and federal law say 60 days.' },
      { slug: 'chase-dispute-charge', label: 'Disputing a Chase credit card charge', fact: 'after the card number, the menu offers "for an unrecognized purchase, or to file a dispute, press three." a specialist answered 2 minutes 14 seconds in and said the line is open 24/7.' },
      { slug: 'capital-one-dispute-charge', label: 'Disputing a Capital One charge', fact: 'saying "I don\'t have a Capital One card" got "let\'s get you to someone who can help," and a live representative 47 seconds in, who confirmed 1-800-CAPITAL is the right number for disputes.' },
      { slug: 'discover-dispute-charge', label: 'Disputing a Discover charge', fact: 'saying we wanted to dispute a charge got a request for the last four of the Social Security number, then a person in billing disputes 2 minutes 3 seconds in, who wouldn\'t give any information without an account.' },
      { slug: 'pnc-dispute-charge', label: 'Disputing a PNC credit card charge', fact: 'saying we wanted to dispute a charge reached a person 2 minutes 16 seconds in, who said a dispute takes "two to three billing cycles."' },
      { slug: 'wells-fargo-dispute-charge', label: 'Disputing a Wells Fargo credit card charge', fact: 'saying "I don\'t have it" at the card number prompt, then a short reason, reached a person 2 minutes 52 seconds in, who said a dispute takes "60 days." debit card claims use separate Wells Fargo numbers.' },
    ],
    ask: 'Ask me which card and bank, the merchant, date and amount of the charge, what went wrong, and whether I want to join when the bank needs the cardholder.',
  },
  {
    key: 'phoneAnxiety',
    title: 'Phone anxiety: an AI can make the calls you hate',
    updated: '2026-11-05',
    answer: (perMinute) => [
      `yes: if you hate calling businesses, an AI can do it for you. call4me is an AI that makes the phone call. tell ChatGPT, Claude or Codex what you need, and it dials, gets through the phone menu and the hold, talks to whoever answers, and brings back the outcome with a transcript. ${costs(perMinute)}`,
      'you choose how much of the call is yours. it can make the whole call, you can listen in without anyone hearing you, or it can wait through the hold and ring you only when a person picks up.',
      'you are not unusual: in a 2025 Research Co. poll of 1,000 US adults, 50% said they feel anxious calling someone they don\'t know. call4me is not therapy or a treatment for anything, and the guide below says which calls are worth practicing yourself and which are fine to hand off.',
    ],
    steps: [
      'tell your assistant the call you have been putting off, in plain words.',
      'it asks you for anything that call needs, in one message, before it dials.',
      'it calls from your call4me number, gets through the menu and the hold, and talks to whoever answers.',
      'if the business asks something only you know, the question comes back to your assistant mid-call, and the caller relays your answer on the line.',
      'you get the outcome and the full transcript, and the recording is in your account.',
    ],
    how: [
      `listening in is the gentlest way to start: ask your assistant to let you listen in, nobody on the call hears you, and you press 1 only if you want to step in. to skip the hold instead, ${joinWhenAnswered}`,
      'the caller calls for you and never claims to be you, and it never reads out card numbers, bank details or passwords.',
    ],
    guide: PHONE_ANXIETY_GUIDE,
    examples: examples('dentist-reschedule', 'dinner-reservation', 'spectrum-retention'),
    holds: [],
    posts: [
      { slug: 'customer-story-flight-credit', label: 'A $100 JSX voucher by phone', fact: 'Grok Bot and call4me called JSX Reservations about a delayed flight and got Jem a $100 courtesy travel voucher, valid for one year. Jem on X: "literally zero chance i was going to do that myself"' },
      { slug: 'reschedule-dentist-appointment', label: 'Rescheduling a dentist appointment', fact: 'a call4me user\'s assistant asked to move a Thursday 3:30 appointment to "Friday after three or anytime Monday" and got Monday, October 5 at noon with the same dentist, in a call under two minutes.' },
    ],
    ask: 'Ask me which call I have been putting off, what I need from it, and whether I want to listen in or be rung when a person picks up.',
  },
  {
    key: 'getQuotes',
    title: 'An AI that calls businesses to get quotes for you',
    updated: '2026-12-22',
    answer: (perMinute) => [
      `call4me is an AI that calls multiple businesses at once to get real price quotes for you. give ChatGPT, Claude or Codex the list of places to call (or ask it to find them) and the exact questions to ask, and call4me dials them in parallel, talks to whoever answers, and brings back every quote side by side with a transcript. ${costs(perMinute)} there is no subscription: you pay per minute from prepaid credits starting at $10.`,
      'websites hide real prices behind "call for a quote" forms, outdated listings or missing fees. calling five or ten places yourself takes an hour of phone trees and repeat explanations. an assistant can place those calls in parallel and hand you a table of out-the-door numbers in minutes.',
    ],
    steps: [
      'tell your assistant what you are pricing, your location or specs, and the exact details you want included (tax, labor, fees, concessions, availability).',
      'your assistant finds the businesses or uses the list you give it, and asks you for anything missing before dialing.',
      'call4me calls the businesses in parallel from your free US number, asks the same questions on every call, and never agrees to buy or puts down a card.',
      'you get back a side-by-side comparison of every quote, plus the full transcript and recording of each call.',
    ],
    how: [
      'people use call4me for every kind of phone quote shopping where prices vary wildly from one place to the next:',
      'apartment and condo rentals: calling leasing offices, property managers and realtors to check real current rent, unit availability, move-in concessions, parking fees and lease terms instead of relying on stale listing sites.',
      'cars, tires and auto shops: pinning down an itemized out-the-door price from car dealers (tax, title, registration and fees included, add-ons stripped out), comparing installed tire sets across shops, or getting quotes on wheel alignments, oil changes and window tinting. on one set of four Blizzak WS90 winter tires in Connecticut, five shops quoted from about $655 to $940.86 for the exact same tires.',
      'home services and local contractors: calling junk haulers, handymen, cleaners, movers, snow removal crews and firewood sellers for same-week availability and all-in pricing.',
      'cash-pay medical, dental and vet care: calling clinics as an uninsured or self-pay patient to compare cash prices before booking. three Houston veterinary clinics quoted from $250 to $755 for the same dog teeth cleaning, with bloodwork and X-rays included at one and extra at the others.',
      'private dining and event venues: calling restaurants and venues to ask about room capacity, food and drink minimums, private room fees and open dates for group dinners or company events.',
      'to keep quotes apples to apples, tell your assistant to ask for an all-in or out-the-door total and to confirm what is included and what costs extra. if a business asks for a callback number, your free call4me US number receives callbacks and takes a message for your assistant.',
    ],
    examples: examples('junk-removal-booking', 'wheel-alignment-cost', 'les-schwab-oil-change', 'private-dining-m-hansik', 'eye-exam-booking'),
    holds: [],
    posts: [
      { slug: 'out-the-door-price', label: 'Out-the-door price from 10 car dealers', fact: 'two call4me users called 10 Toyota and BMW dealers; San Francisco Toyota honored a $46,530 out-the-door RAV4 price a day after its written deadline, and Car Place Dallas called its protection package optional and quoted $102,000 out the door on an M3.' },
      { slug: 'winter-tire-prices', label: 'Winter tire quotes across 5 shops', fact: 'the same four Bridgestone Blizzak WS90 snow tires in 205/55R16, installed, ran from about $655 at Firestone to $940.86 at VIP Tires & Service, a $286 spread for the same tires on the same car.' },
      { slug: 'dog-teeth-cleaning-cost', label: 'Dog teeth cleaning quotes from three vets', fact: 'an assistant asked three Houston area clinics the same questions, and the quotes ran from $250 to $755 before extras, with bloodwork and X-rays included at one clinic and not at the others.' },
      { slug: 'private-dining-room-cost', label: 'Private dining room quotes', fact: 'recorded calls to restaurants asking for room minimums, capacity, deposit rules and available dates before booking.' },
      { slug: 'meta-muse-supplier-quotes', label: 'Calling suppliers for quotes', fact: 'how an assistant calls multiple suppliers with the same brief and brings back comparable pricing and lead times.' },
    ],
    ask: 'Ask me what I am getting quotes for, the exact specs or address, which businesses to call (or the area to search), and what fees or details every quote must include.',
    faq: [
      {
        q: 'can an AI call multiple businesses to get quotes for me?',
        a: 'yes. call4me runs multiple calls in parallel from ChatGPT, Claude or Codex, asking each business the same questions (rent and concessions, out-the-door car or tire totals, contractor estimates, self-pay clinic prices, or private dining minimums) and returning every quote with its transcript. it never buys anything or gives a card.',
      },
      {
        q: 'is there an AI that calls for quotes without a subscription?',
        a: 'yes. call4me has no required subscription: you load prepaid credits from $10 that never expire, and pay $0.25 a minute from pickup (half price on hold, unanswered calls free). a short 1 to 2 minute quote call costs 25 to 50 cents.',
      },
    ],
  },
  {
    key: 'internationalCalls',
    title: 'An AI that makes international and foreign-language phone calls for you',
    updated: '2026-12-27',
    answer: (perMinute) => [
      `call4me is an AI that calls businesses in other countries and speaks the local language for you. from your free US number, you can call businesses in any country without buying a local number first. calls to the US and Canada cost the standard ${perMinute} from pickup, and so do calls to landlines in most of Europe. mobiles there cost more (from $0.40/min in the UK and France), the UAE and Japan cost $0.40/min, and China costs $1.15/min. every country's price is on the pricing page. unanswered calls are free.`,
      'you do not need to speak the language of the country you are calling. tell ChatGPT, Claude or Codex what you need in English (or your own language) and which language the business speaks, and the AI caller holds the entire conversation naturally in Japanese, Spanish, French, German, Italian, Portuguese, Dutch or another language, then brings back the result and transcript.',
    ],
    steps: [
      'tell your assistant the business, country and phone number (or ask it to look up the local number), what you want to ask or book, and the language to speak.',
      'call4me dials the international number from your free US number (or from a local call4me number in that country if you bought one in your account, or your own verified caller ID).',
      'the AI caller opens and runs the entire call in the local language, handles foreign phone trees and hold queues, and asks your assistant mid-call if the business needs a detail.',
      'you get back the outcome and full transcript in your assistant, with the recording saved in your account.',
    ],
    how: [
      'where international and foreign-language calls are most useful:',
      'traveling in Japan without speaking Japanese: booking restaurants and private rooms that only take reservations by phone, checking whether Tokyo or Kyoto shops actually have an item on the shelf, or changing a rental car pickup. in November 2026, four call4me users placed 78 calls in Japanese to Bic Camera, Yodobashi Camera and Kyoto tea shops, and Yodobashi Camera in Kyoto held a pair of smart glasses for four days under a foreign mobile number.',
      'living abroad as an expat in Europe or the UAE: calling Spanish, French, German, Italian, Dutch or UK utilities, clinics, banks, landlords, auto shops and municipal offices in the local language when online portals fail or require a phone call.',
      'international travel hiccups: calling foreign airport baggage offices, local hotel front desks, European VAT refund lines like Global Blue, or overseas airline contact centers across time zones (you can also schedule calls for local business hours).',
      'how caller ID and local numbers work: every account gets a free US number that can dial the US, Canada, the UK, Europe and the other destinations listed above right away (the business sees a US caller ID). if you call one country often or want a local caller ID, you can add a local call4me number in supported countries at our phone carrier\'s exact cost with no markup, or verify your own phone number as caller ID.',
      'unlike Google Gemini\'s Call for Me (which requires a Pixel 11, a US SIM and only calls US numbers), call4me works from any phone or computer inside ChatGPT (including the UK, EU, Switzerland and UAE), Claude, Codex and other MCP clients.',
    ],
    examples: examples('lai-wah-heen-private-dining', 'etihad-complaint-follow-up'),
    holds: [],
    posts: [
      { slug: 'check-store-stock-in-japan', label: 'Checking store stock in Japan in Japanese (78 calls)', fact: 'four call4me users had their AI assistant make 78 calls in Japanese to Bic Camera, Yodobashi Camera and Kyoto tea shops; Yodobashi Camera in Kyoto checked the shelf by eye and held XREAL smart glasses for four days under a foreign mobile number.' },
      { slug: 'zessan-otemachi-private-room', label: 'Booking a Tokyo private room in Japanese', fact: 'a 1 minute 38 second call entirely in Japanese booked a same-day 6 PM private room at Zessan Otemachi in Tokyo for three adults and a baby, confirming the ¥10,000 per adult minimum spend.' },
      { slug: 'extend-a-rental-car', label: 'Changing a rental car in Japan in Japanese', fact: 'ORIX Rent-A-Car in Naha kept a missed-pickup reservation open and let it start the next morning from a different branch at the same price, arranged by phone in Japanese.' },
      { slug: 'global-blue-customer-service-number', label: 'Global Blue VAT refund customer service', fact: 'a recorded call testing Global Blue\'s customer service line for international shopping tax refunds.' },
      { slug: 'paradox-hotel-vancouver', label: 'Calling a hotel in Canada', fact: 'a recorded call to Paradox Hotel Vancouver confirming details directly with the property.' },
    ],
    ask: 'Ask me which country and business to call, what language the caller should speak, what I need to book or ask, and whether the call should wait for local business hours.',
    faq: [
      {
        q: 'is there an AI that makes phone calls in the UK, Europe or the UAE?',
        a: 'yes. call4me calls businesses across the UK, all EU and EEA countries and Switzerland from your free US number, at $0.25/min to landlines in most of them and more to mobiles (the pricing page lists each country), and calls the UAE and Japan for $0.40/min, with no US-only phone or SIM requirement. the ChatGPT plugin is also listed in the UK, EU, Switzerland and UAE, and MCP works worldwide in Claude and Codex.',
      },
      {
        q: 'can an AI make a phone call in Japanese, Spanish or French for me?',
        a: 'yes. tell your assistant in English what you want and which language the business speaks. call4me\'s voices speak Japanese, Spanish, French, German, Italian, Portuguese and more, running the whole call in that language and returning the summary and transcript to you.',
      },
    ],
  },
  {
    key: 'travelCalls',
    title: 'An AI that calls airlines, hotels and rental car companies for you',
    updated: '2026-12-22',
    answer: (perMinute) => [
      `call4me is an AI that calls airlines, hotels, rental car companies and travel booking sites for you. tell ChatGPT, Claude or Codex your confirmation code and what went wrong, and call4me navigates the phone tree, waits through the hold queue, talks to the agent, and either finishes the request or rings your phone the moment a human picks up. ${costs(perMinute)}`,
      'travel holds are some of the longest in consumer support: on our timed recordings, Priceline took 25:09, United took 19:09, Delta took 16:15 and Alaska Airlines took 12:44 to reach a person. call4me waits through those queues at half price so you do not have to.',
    ],
    steps: [
      'give your assistant the airline, hotel or rental company, your confirmation or record locator, passenger or renter name, and what you want (rebook, cash refund, extension, baggage status or room request).',
      'decide whether the AI caller should complete the ask itself, ask you mid-call before accepting a price, or ring your phone as soon as a live agent answers.',
      'call4me works through the menu and hold queue, confirms every fee or refund amount, and never accepts a voucher instead of cash or approves an extra charge unless you say yes.',
      'you get back the confirmation details, refund timeline and full transcript.',
    ],
    how: [
      'flight delays, cancellations and refunds: ask your assistant to request a cash refund to the original card rather than a flight credit, chase a delay voucher, or check rebooking options. on two recorded Frontier Airlines calls after delays, one user got a ~$235 cash refund for a missed connection in under six minutes and another confirmed a $57.96 airfare refund. on JSX, a single call got a user a $100 courtesy travel voucher for a delayed flight.',
      'rental car extensions and local counters: call the rental company\'s extension line before the car is due back to get an all-in total with taxes and fees and lock in the extra days, or call a local airport counter directly for on-lot availability or a closed-out PDF receipt. in recorded calls, Avis\'s extension team added a day and changed the return airport for $132.08 all-in, and Budget extended an active rental for 12 more days for $494.24 including the $12 change fee.',
      'hotels and delayed baggage: call the front desk or hotel accounting directly to confirm early check-in, late checkout, parking rules, holding packages for an incoming guest, or releasing a billing hold, or follow up with airport baggage desks on a delayed bag file.',
      `some companies require the primary traveler or cardholder on the line before changing a booking (for example, Avis would not change a pickup time in Spain without speaking to the renter). when that happens, ${joinWhenAnswered}`,
    ],
    examples: examples('etihad-complaint-follow-up', 'hijinx-hotel-irvine'),
    holdHeading: 'How long travel lines took to reach a person',
    holds: holds('priceline-customer-service', 'united-change-flight', 'delta-customer-service', 'alaska-airlines-customer-service', 'southwest-airlines-phone-number', 'expedia-customer-service-number', 'hertz-customer-service-number', 'etihad-customer-service', 'jetblue-customer-service', 'enterprise-customer-service-number'),
    posts: [
      { slug: 'frontier-airlines-refund', label: 'Frontier Airlines refund after a delay (2 calls)', fact: 'on two real calls after delays, Frontier processed a ~$235 cash refund to the original card for a missed connection in 5:40, and confirmed a $57.96 airfare refund on an overnight delay.' },
      { slug: 'customer-story-flight-credit', label: 'A $100 JSX voucher by phone', fact: 'Grok Bot and call4me called JSX Reservations about a delayed flight and got Jem a $100 courtesy travel voucher, valid for one year.' },
      { slug: 'united-change-flight', label: 'Changing a United flight by phone', fact: 'saying "flight change fee" reached United\'s reservations queue, and a live agent answered 19 minutes 9 seconds into the call.' },
      { slug: 'extend-a-rental-car', label: 'Extending a rental car at Avis and Budget', fact: 'Avis added a day and changed the return airport for $132.08 all-in; Budget extended an active rental for 12 more days for $494.24 all-in after mid-call approval.' },
      { slug: 'etihad-customer-service', label: 'Etihad Airways customer service', fact: 'pressing 1, cabin class, then 2 reached a live Etihad agent 2 minutes 21 seconds in to follow up on an existing complaint.' },
      { slug: 'virgin-hotels-new-york-parking', label: 'Virgin Hotels New York parking inquiry', fact: 'a recorded call directly to the hotel confirming current parking rules and options before arrival.' },
    ],
    ask: 'Ask me which airline, hotel or rental car company to call, the confirmation code and name on the booking, what change or refund I want, and whether to patch me in once an agent picks up.',
    faq: [
      {
        q: 'can an AI call the airline to change my flight or get a refund?',
        a: 'yes. call4me calls the airline, gets through the phone menu and waits on hold at half price ($0.125/min), then talks to the agent or rings your phone when a human picks up. in recorded calls, call4me secured a ~$235 cash refund from Frontier for a missed connection and a $100 delay voucher from JSX.',
      },
      {
        q: 'can an AI extend a rental car or call a hotel for me?',
        a: 'yes. call4me calls rental extension lines like Avis and Budget to get an all-in quote, checks the price with you mid-call, and locks in the extension, or calls a hotel front desk directly for parking, package holds, late checkout or billing questions.',
      },
    ],
  },
  {
    key: 'checkStoreStock',
    title: 'An AI that calls stores to check stock and hold items for you',
    updated: '2026-12-22',
    answer: (perMinute) => [
      `call4me is an AI that calls retail stores, asks a real person to check the shelf, and asks them to hold the item for pickup under your name. give ChatGPT, Claude or Codex the item name, SKU or style number, and the stores near you, and call4me calls them in parallel so you do not waste a drive on a wrong "in stock" website badge. ${costs(perMinute)}`,
      'from October 17 to November 25, 2026, call4me users\' assistants made 293 calls asking stores whether an item was physically in stock, and asked 13 stores to hold an item. seven of the 13 said yes, usually until closing, and asked for nothing more than a name.',
    ],
    steps: [
      'give your assistant the exact product name, size or color, and the store SKU, UPC, part number or style number.',
      'tell it which stores or ZIP code to call, and whether to ask the store to set the item aside under your name if they have it.',
      'call4me calls multiple stores in parallel, asks for the right department, and asks an employee to physically check the shelf or the store\'s own system.',
      'you get back which stores actually have it, the in-store price, restock timing if they are out, and whether a hold is waiting for you.',
    ],
    how: [
      'why calling beats a website badge: in our 293 stock-check calls, website inventory and automated phone lines were repeatedly out of date or pointed back to the app. the answers people could actually drive over for came from a human employee walking to the shelf or checking the store\'s internal system.',
      'parallel hunts save hours: one call4me user\'s assistant called 18 stores in 8 minutes hunting for a seasonal drink; another called 8 hardware suppliers in 21 minutes for a specific run capacitor until a local supply house walked to the shelf and found three.',
      'how store holds work: ask for a same-day hold until closing under your name. Macy\'s, Suitsupply, Men\'s Wearhouse and local shops all said yes with no credit card or deposit. the stores that said no (Walmart Auto Care Center, Shoppers Drug Mart, EB Games) all refused on scarce last-unit or launch-day stock and told the caller to order online for pickup instead.',
      'works abroad too: if you are shopping in Japan or Europe, call4me calls the store in the local language and asks staff to check the shelf or set the item aside.',
    ],
    examples: examples('dress-shoes-hold', 'costco-tire-order'),
    holds: [],
    posts: [
      { slug: 'call-a-store-to-check-stock', label: 'How to check if a store has something in stock (293 calls)', fact: 'from October 17 to November 25, 2026, 293 calls from 45 call4me users checked shelf stock on hardware parts, apparel, tires, drinks and electronics, including 18 stores called in 8 minutes.' },
      { slug: 'ask-a-store-to-hold-an-item', label: 'Asking 13 stores to hold an item', fact: 'seven of 13 stores said yes, usually until closing, asking only for a name (Macy\'s, Suitsupply, a hobby shop); Walmart, Shoppers Drug Mart and EB Games said no on scarce launch items.' },
      { slug: 'customer-story-joe-dress-shoes', label: 'Putting dress shoes on hold at Men\'s Wearhouse', fact: 'a single call confirmed the exact size in stock in Washington, DC and had staff hold the pair for same-day pickup.' },
      { slug: 'check-store-stock-in-japan', label: 'Checking store stock in Japan in Japanese', fact: '78 calls in Japanese to Bic Camera, Yodobashi Camera and Kyoto tea shops; Yodobashi Camera in Kyoto held smart glasses for four days.' },
      { slug: 'iphone-duo-in-stock', label: 'Finding hard-to-get electronics in stock', fact: 'how calling stores directly confirms real on-hand stock when online trackers lag.' },
      { slug: 'needoh-in-stock', label: 'Checking local store stock for popular holiday items', fact: 'recorded stock-check calls confirming which shelves actually had units left.' },
    ],
    ask: 'Ask me the exact product name, size/color, SKU or item number, the stores or area to call, and the name to put a hold under if a store has it.',
    faq: [
      {
        q: 'is there an AI that calls stores to check if something is in stock?',
        a: 'yes. call4me calls one or many stores in parallel from ChatGPT, Claude or Codex, gives the SKU or product name to a human employee, and asks them to check the shelf. across 293 real stock-check calls, calling a person caught out-of-date website badges and confirmed real on-hand stock.',
      },
      {
        q: 'can an AI call a store and ask them to hold an item for me?',
        a: 'yes. when call4me users asked 13 stores to set an item aside, seven said yes (usually until closing time) and only asked for a name, with no card or deposit. scarce last-unit or launch-day items are the main exception.',
      },
    ],
  },
  {
    key: 'pharmacyCalls',
    title: 'An AI that calls pharmacies to check prescription stock for you',
    updated: '2026-12-22',
    answer: (perMinute) => [
      `call4me is an AI that calls pharmacies for you to check whether a prescription is in stock, transfer a prescription to a pharmacy that has it, or follow up on a stalled pharmacist review. connect call4me to Claude, Claude Code, Codex, Cursor or another MCP client, give it the medication name, strength and pharmacies near you, and it calls them in parallel and brings back what each pharmacist said. ${costs(perMinute)}`,
      'important platform note: ChatGPT\'s plugin does not allow medical or prescription calls, so use Claude, Codex, another MCP client, or your call4me account page for pharmacy calls. if you want the call deleted afterwards, turn on zero data retention (1.5x the per-minute rate): call4me deletes the brief, pharmacy name, transcript, outcome and carrier recording an hour after the call ends.',
    ],
    steps: [
      'tell your assistant (in Claude, Codex or another MCP client) the exact medication name, strength (for example, 20 mg or 30 mg), form (IR or XR, brand or generic), quantity and the pharmacies or ZIP code to call.',
      'for stock checks only, your assistant asks without sharing your date of birth, address or insurance details.',
      'call4me calls multiple pharmacies in parallel, gets through automated pharmacy menus, and asks a person in the pharmacy whether they can fill it today.',
      'once a pharmacy confirms stock, you can have call4me call back to register you and start the prescription transfer, or ring your phone to join when the pharmacist picks up.',
    ],
    how: [
      'checking shortage medications (Adderall, Vyvanse, GLP-1s and more): FDA shortage lists only report manufacturer supply, not what is on the shelf down the street. on one morning in October 2026, a call4me user\'s assistant called 10 South Florida pharmacies about Adderall 30 mg (IR or XR, brand or generic) in under an hour, getting straight answers from five and a tip to check insurance mail-order rules.',
      'transferring a prescription: call the new pharmacy first to confirm it is in stock, then register as a patient (name, date of birth, address, phone, insurance or self-pay) and give them the old pharmacy\'s name and phone number. in three recorded calls, call4me checked stock at a San Francisco Walgreens, registered the patient, and had Amazon Pharmacy transfer the prescription out in under five minutes.',
      'unblocking stalled reviews and specialty pharmacies: when an online or specialty pharmacy leaves a prescription stuck in review, a live call to clinical customer care moves it faster than waiting on email. on our recorded Amazon Pharmacy call, a representative marked stuck prescriptions as important and the "ready to order" email arrived 48 minutes after we dialed.',
      'privacy with zero data retention: turn on zero data retention in your account (or ask your agent to set zero_data_retention on a single call) and call4me skips third-party monitoring and deletes the call\'s brief, goal, transcript, outcome and Telnyx recording an hour after it ends.',
    ],
    examples: examples('adderall-stock-check', 'prescription-transfer-out', 'expedite-review'),
    holdHeading: 'How long pharmacy lines took to reach a person',
    holds: holds('amazon-pharmacy-phone-number'),
    posts: [
      { slug: 'adderall-shortage', label: 'Calling 10 pharmacies for Adderall 30 mg in the shortage', fact: 'a call4me user\'s assistant called 10 South Florida pharmacies in one morning; all five that answered were out, with no restock date, and one pharmacist flagged insurance mail-order as a separate supply channel.' },
      { slug: 'how-to-transfer-a-prescription', label: 'Transferring a prescription from Amazon Pharmacy to Walgreens (3 calls)', fact: 'three calls in about 30 minutes confirmed stock at Walgreens, completed patient registration, got a $109.89 self-pay quote, and had Amazon Pharmacy send the transfer in under five minutes.' },
      { slug: 'amazon-pharmacy-phone-number', label: 'Amazon Pharmacy clinical customer care', fact: 'a representative answered 3 minutes 40 seconds in, marked stuck prescriptions as important, and the "ready to order" email arrived 48 minutes after dialing.' },
      { slug: 'walgreens-specialty-pharmacy-phone-number', label: 'Walgreens Specialty Pharmacy phone route', fact: 'a recorded call mapping the menu and wait to reach a live representative at Walgreens Specialty Pharmacy.' },
    ],
    ask: 'Ask me whether I am checking prescription stock, transferring a prescription, or following up on a fill; the medication name, strength and form; the pharmacies or ZIP code to call; and whether to turn on zero data retention.',
    faq: [
      {
        q: 'is there an AI that calls pharmacies to check if Adderall or my prescription is in stock?',
        a: 'yes. call4me calls multiple pharmacies in parallel through Claude, Codex or another MCP client (not the ChatGPT plugin, which restricts medical calls) to ask whether they can fill your exact medication and strength. it checks stock without sharing personal health details unless you ask it to transfer or register, and optional zero data retention deletes the transcript and recording an hour after the call ends.',
      },
      {
        q: 'can an AI transfer my prescription to another pharmacy?',
        a: 'yes. in three recorded calls, call4me confirmed stock at a Walgreens, completed new-patient registration, and had Amazon Pharmacy transfer the prescription over in under five minutes. for controlled substances, check your state\'s rules and your prescriber, since many controlled prescriptions require a new script from the doctor rather than a pharmacy-to-pharmacy transfer.',
      },
    ],
  },
];
