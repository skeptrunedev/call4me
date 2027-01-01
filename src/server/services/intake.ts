/**
 * What a caller must know before it dials, per kind of call. A person booking a doctor's
 * appointment has the patient's name, date of birth, phone, and insurance in front of them;
 * the caller can only share what it was given, so the agent collects all of it first.
 *
 * Fields that are the same on every call (name, DOB, phone, address, insurance) live in the
 * account's saved profile and are filled from it; per-call fields come with the call.
 */
import { DEFAULT_VOICE, VOICES, type Voice } from '../voice/voices';

export type ProfileKey =
  | 'full_name'
  | 'name_pronunciation'
  | 'assistant_name'
  | 'accent'
  | 'voice'
  | 'answering_instructions'
  | 'date_of_birth'
  | 'phone'
  | 'email'
  | 'address'
  | 'insurance_carrier'
  | 'insurance_member_id'
  | 'insurance_group_number'
  | 'dental_insurance_carrier'
  | 'dental_insurance_member_id'
  | 'vehicle'
  | 'vin'
  | 'frequent_flyer_numbers'
  | 'known_traveler_number'
  | 'redress_number';

export interface ProfileField {
  label: string;
  ask: string;
  check?: (v: string) => string | null;
  /** Health insurance details or a government identifier: never asked for on surfaces that forbid restricted data (see catalog). */
  restricted?: true;
  /** Opt-in: never reported missing, so agents don't ask for it unless the user brings it up. */
  optional?: true;
}

/**
 * Phonetic notation (ˈfʁeːdəʁɪk), which the voice model spells out instead of saying
 * (call_q0mbpzc6kr4umzc0, Dec 31, 2026). Not ə, which is a letter in Azerbaijani names.
 */
const IPA = /[\u0250-\u0258\u025A-\u02AF\u02C8\u02CC\u02D0]/;

export const PROFILE_FIELDS: Record<ProfileKey, ProfileField> = {
  full_name: { label: 'full name', ask: "What's your full legal name (as it appears on your ID/insurance card)?" },
  name_pronunciation: { label: 'name pronunciation', ask: 'Only if the user asks for it, or their name is easy to say wrong: how to say their name, written the way it sounds, stressed syllable in capitals (e.g. "ah-MEER tah-ree-GAHT"). The caller says it exactly this way.', check: (v) => (IPA.test(v) ? `write it the way it sounds in ordinary letters, not in phonetic symbols, which the caller reads out as they're written (got "${v}")` : null), optional: true },
  assistant_name: { label: 'assistant name', ask: 'Only if the user asks for it: a first name the caller introduces itself with ("Hi, I\'m Sam, Alex\'s assistant"). Unset, it is just "Alex\'s assistant".', check: (v) => (/^[\p{L}][\p{L}' -]*$/u.test(v) ? null : `use a first name, letters only (got "${v}")`), optional: true },
  accent: { label: 'caller accent', ask: 'Only if the user asks for it: the accent or dialect the caller speaks with on every call, e.g. "Austrian German" or "Scottish". Unset, it uses its voice\'s own.', check: (v) => (/^[\p{L}][\p{L}' -]*$/u.test(v) ? null : `name an accent, letters only, e.g. "Austrian German" (got "${v}")`), optional: true },
  voice: { label: 'caller voice', ask: `Only if the user asks for it: the voice the caller speaks with on every call, placed or answered, one of ${VOICES.join(', ')} (hear each at https://call4.me/voices). A call's own voice overrides it. Unset, it is ${DEFAULT_VOICE}.`, check: (v) => (isVoice(v) ? null : `pick one of ${VOICES.join(', ')} (got "${v}")`), optional: true },
  answering_instructions: { label: 'answering instructions', ask: 'Only if the user asks for it: standing instructions for calls their call4me number answers, and what it may accept on them without asking (e.g. "Accept collect calls from jails and prisons by pressing 1, then take the inmate\'s name, facility and message").', optional: true },
  date_of_birth: { label: 'date of birth', ask: "What's your date of birth?", check: (v) => (parseDate(v) ? null : 'write the full date with its year, e.g. 14 March 1990 or 1990-03-14') },
  phone: { label: 'phone number', ask: "What's the best phone number for them to reach you?", check: (v) => phoneProblem(v) },
  email: { label: 'email', ask: 'What email should they use if they need one?' },
  address: { label: 'home address', ask: "What's your home address (street, city, state, ZIP)?" },
  insurance_carrier: { label: 'health insurance carrier', ask: 'Who is your health insurance with (carrier and plan), or are you self-pay?', restricted: true },
  insurance_member_id: { label: 'health insurance member ID', ask: "What's the member ID on your health insurance card?", restricted: true },
  insurance_group_number: { label: 'health insurance group number', ask: "What's the group number on your health insurance card?", restricted: true },
  dental_insurance_carrier: { label: 'dental insurance carrier', ask: 'Who is your dental insurance with, or are you self-pay?', restricted: true },
  dental_insurance_member_id: { label: 'dental insurance member ID', ask: "What's the member ID on your dental insurance card?", restricted: true },
  vehicle: { label: 'vehicle (year, make, model, mileage)', ask: "What's your car's year, make, model, and roughly how many miles?" },
  vin: { label: 'VIN', ask: "What's your car's VIN (17 characters, on the registration or driver's door)?" },
  frequent_flyer_numbers: { label: 'frequent flyer numbers', ask: 'Your frequent flyer numbers and status, per airline (e.g. "United MileagePlus AB123456, Premier Gold; Delta SkyMiles 1234567890")?' },
  known_traveler_number: { label: 'Known Traveler Number (TSA PreCheck / Global Entry)', ask: "Do you have TSA PreCheck or Global Entry? What's your Known Traveler Number (KTN)?", restricted: true },
  redress_number: { label: 'TSA Redress number', ask: 'Do you have a TSA Redress number? (Most people don\'t.)', restricted: true },
};

export interface IntakeField {
  key: string;
  label: string;
  /** The question the agent should ask the user when this is missing. */
  ask: string;
  required: boolean;
  /** Filled from the saved profile when the call doesn't provide it. */
  profile?: ProfileKey;
  /** Skip this requirement when the call's details say so (e.g. self-pay needs no member ID). */
  unlessSelfPay?: boolean;
  /** Required fields sharing a group are alternatives: any one of them satisfies the group. */
  anyOf?: string;
  /**
   * A secret for this call only (an account PIN): never saved to the profile, masked in the
   * stored brief and transcript, shared by the caller only when the rep asks to verify.
   */
  sensitive?: boolean;
  /** Format check for per-call fields; returns the problem or null. */
  check?: (v: string) => string | null;
  /** The answer is a decision the caller may act on (times, limits, refund vs rebook), not just a fact to share. */
  grants?: boolean;
}

export interface Category {
  slug: string;
  name: string;
  examples: string;
  fields: IntakeField[];
  /** The call itself is about restricted data (health information, account secrets): left out where that is forbidden. */
  restricted?: true;
}

const req = (key: string, label: string, ask: string, extra: Partial<IntakeField> = {}): IntakeField => ({ key, label, ask, required: true, ...extra });
const opt = (key: string, label: string, ask: string, extra: Partial<IntakeField> = {}): IntakeField => ({ key, label, ask, required: false, ...extra });
const fromProfile = (key: ProfileKey, required = true, extra: Partial<IntakeField> = {}): IntakeField => ({ key, label: PROFILE_FIELDS[key].label, ask: PROFILE_FIELDS[key].ask, required, profile: key, ...extra });

const WHEN = req('availability', 'when you can go', 'Which days and times work for you (e.g. "weekday mornings next week" or "Tue/Thu after 3pm")?', { grants: true });

export const CATEGORIES: Category[] = [
  {
    slug: 'medical',
    name: 'Doctor, specialist, therapy, labs, urgent care',
    restricted: true,
    examples: 'book/reschedule/cancel a doctor visit, physical, specialist consult, therapy session, lab or imaging appointment',
    fields: [
      fromProfile('full_name', true, { key: 'patient_full_name', label: "patient's full name" }),
      fromProfile('date_of_birth', true, { key: 'patient_date_of_birth', label: "patient's date of birth" }),
      fromProfile('phone'),
      req('patient_status', 'new or existing patient', 'Have you been seen at this office before (new or existing patient)?'),
      req('reason', 'reason for the visit', 'What is the visit for (e.g. annual physical, follow-up, a specific symptom)?'),
      fromProfile('insurance_carrier'),
      fromProfile('insurance_member_id', true, { unlessSelfPay: true }),
      fromProfile('insurance_group_number', false),
      WHEN,
      opt('provider', 'preferred doctor', 'Do you want a specific doctor or provider?'),
      opt('referral', 'referral', 'Do you have a referral (from whom)?'),
      fromProfile('address', false),
    ],
  },
  {
    slug: 'dental',
    name: 'Dentist, orthodontist, oral surgeon',
    restricted: true,
    examples: 'cleaning, checkup, filling, tooth pain, ortho consult',
    fields: [
      fromProfile('full_name', true, { key: 'patient_full_name', label: "patient's full name" }),
      fromProfile('date_of_birth', true, { key: 'patient_date_of_birth', label: "patient's date of birth" }),
      fromProfile('phone'),
      req('patient_status', 'new or existing patient', 'Have you been to this dentist before (new or existing patient)?'),
      req('reason', 'reason for the visit', 'What is it for (cleaning, checkup, pain, a specific procedure)?'),
      fromProfile('dental_insurance_carrier'),
      fromProfile('dental_insurance_member_id', true, { unlessSelfPay: true }),
      WHEN,
      opt('provider', 'preferred dentist or hygienist', 'Do you want a specific dentist or hygienist?'),
    ],
  },
  {
    slug: 'restaurant',
    name: 'Restaurant reservation',
    examples: 'book, change, or cancel a table; ask about a private room or waitlist',
    fields: [
      fromProfile('full_name', true, { key: 'reservation_name', label: 'name for the reservation', ask: 'What name should the reservation be under?' }),
      req('party_size', 'party size', 'How many people?'),
      req('date', 'date', 'Which day?'),
      req('time_window', 'acceptable time window', 'What time, and what range is acceptable (e.g. 7pm, anything 6:30-8)?', { grants: true }),
      fromProfile('phone'),
      opt('seating', 'seating preference', 'Any seating preference (bar, patio, booth)?'),
      opt('occasion', 'occasion or dietary needs', 'Any occasion or dietary restrictions to mention?'),
    ],
  },
  {
    slug: 'veterinary',
    name: 'Vet, groomer, boarding',
    examples: 'vet visit, vaccines, grooming, boarding',
    fields: [
      fromProfile('full_name', true, { key: 'owner_full_name', label: "owner's full name", ask: "What's the pet owner's full name?" }),
      fromProfile('phone'),
      req('pet', 'pet name, species/breed, age', "What's your pet's name, species/breed, and age?"),
      req('client_status', 'new or existing client', 'Have you been to this clinic before?'),
      req('reason', 'reason for the visit', 'What is the visit for?'),
      WHEN,
    ],
  },
  {
    slug: 'auto_service',
    name: 'Car service, repair, parts counter',
    examples: 'oil change, repair, recall, parts price and availability, service appointment',
    fields: [
      fromProfile('full_name'),
      fromProfile('phone'),
      fromProfile('vehicle', true),
      req('request', 'what you need', 'What do you need done, or which part (and any symptoms)?'),
      fromProfile('vin', false),
      opt('availability', 'when you can drop off', 'When could you bring the car in?'),
    ],
  },
  {
    slug: 'auto_sales',
    name: 'Car dealership sales',
    examples: 'availability and price of a car, test drive, out-the-door quote, trade-in',
    fields: [
      fromProfile('full_name'),
      fromProfile('phone'),
      req('vehicle_interest', 'car you are asking about', 'Which car (year/make/model/trim, or the stock number or listing link)?'),
      req('questions', 'what to find out', 'What do you want to know (availability, out-the-door price, test drive time, financing)?'),
      opt('trade_in', 'trade-in', 'Do you have a trade-in (year/make/model/miles)?'),
      opt('budget', 'budget or target price', 'Is there a price you want to stay under?', { grants: true }),
    ],
  },
  {
    slug: 'home_service',
    name: 'Home services',
    examples: 'plumber, electrician, HVAC, cleaner, handyman, locksmith, movers',
    fields: [
      fromProfile('full_name'),
      fromProfile('phone'),
      fromProfile('address', true, { key: 'service_address', label: 'service address' }),
      req('issue', 'what needs doing', 'What needs doing, and how urgent is it?'),
      WHEN,
      opt('budget', 'budget', 'Any budget or price you want to stay under?', { grants: true }),
    ],
  },
  {
    slug: 'personal_care',
    name: 'Salon, barber, spa, fitness',
    examples: 'haircut, color, nails, massage, personal training',
    fields: [fromProfile('full_name', true, { ask: 'What name should the appointment be under?' }), fromProfile('phone'), req('service', 'service', 'Which service?'), WHEN, opt('provider', 'preferred stylist or provider', 'Anyone specific you want?')],
  },
  {
    slug: 'internet_new_service',
    name: 'Home internet: new service',
    examples: 'sign up for internet at a new address, compare plans and install dates, switch providers',
    fields: [
      fromProfile('full_name', true, { label: 'account holder full legal name' }),
      fromProfile('address', true, { key: 'service_address', label: 'service address (with unit/apt)', ask: "What's the service address, including apartment or unit number?" }),
      fromProfile('phone'),
      fromProfile('email'),
      req('plan', 'plan or what to find out', 'Which plan/speed do you want, or what should the caller find out (e.g. "cheapest plan with at least 500 Mbps, no contract")?'),
      req('start', 'service start and install', 'When do you need service to start, and do you want a self-install kit or a technician (which days/times work for the install)?', { grants: true }),
      req(
        'credit_check',
        'if they want a credit check',
        'The provider may want a credit check with your Social Security number, which the caller will never say on the phone. What should it do instead: accept a deposit (up to about $100), sign up for prepay/autopay with no credit check (e.g. Xfinity Easy Enroll), or set things up so you finish the ID step online or in a store?',
        { grants: true },
      ),
      opt('budget', 'most you will pay per month', "What's the most you'll pay per month (including equipment), and is a contract OK?", { grants: true }),
      opt('equipment', 'rent or own the modem/router', 'Do you want to rent their modem/router or use your own?'),
      fromProfile('date_of_birth', false),
    ],
  },
  {
    slug: 'internet_existing_account',
    name: 'Home internet: existing account',
    restricted: true,
    examples: 'outage, billing dispute, lower the bill, change plan, move service, cancel, retention offer',
    fields: [
      fromProfile('full_name', true, { label: 'account holder name', ask: "What's the account holder's full name, as it appears on the bill?" }),
      req('account_number', 'account number', 'What is your account number (top of the bill or in the app)?', { anyOf: 'account' }),
      fromProfile('address', true, { key: 'service_address', label: 'service address', ask: "What's the service address on the account?", anyOf: 'account' }),
      fromProfile('phone'),
      req('account_pin', 'account PIN or security code', "What's the account PIN, passcode, or security code they use to verify you by phone (Verizon: 4-digit account PIN; Spectrum: security code on the bill; Cox: PIN at the top right of the bill; AT&T: account passcode; T-Mobile: account PIN)? It's used for this call only and never saved.", { sensitive: true }),
      req(
        'request',
        'what you need',
        'What do you need? Outage: since when, modem lights, already restarted? Bill: which bill, amount, which charge? Move: new address and dates? Cancel: why, and any competitor offer (price and speed)?',
      ),
      req('limits', 'what the caller may agree to', 'What can the caller agree to without checking with you (max monthly price, contract length, whether to take a retention offer or go ahead and cancel)?', { grants: true }),
    ],
  },
  {
    slug: 'flight_change',
    name: 'Flight rebooking, change, or refund',
    examples: 'rebook after a cancellation or delay, change dates, same-day change, cancel for a refund',
    fields: [
      req('airline', 'airline and where it was booked', 'Which airline is the flight on, and did you book directly with the airline or through a site like Expedia (if so, that site\'s itinerary number too)?'),
      req('confirmation_code', 'confirmation code (record locator)', "What's the 6-character confirmation code?", { anyOf: 'booking', check: (v) => (/^[A-Z0-9]{6}$/i.test(v.replace(/\s/g, '')) ? null : 'a confirmation code is 6 letters/digits') }),
      req('ticket_number', 'e-ticket number', "What's the 13-digit ticket number (on the receipt email)?", { anyOf: 'booking', check: (v) => (v.replace(/\D/g, '').length === 13 ? null : 'a ticket number is 13 digits') }),
      fromProfile('full_name', true, { key: 'passenger_names', label: 'passenger names exactly as on ID', ask: 'Who is travelling? Every passenger\'s full name exactly as on their ID.' }),
      fromProfile('date_of_birth', true, { key: 'passenger_dates_of_birth', label: 'passenger dates of birth', ask: "Each passenger's date of birth (required for TSA Secure Flight)?" }),
      req('current_flight', 'the flight as booked', 'Which flight is it now: flight number, date, and route (with any connections)?'),
      req('situation', 'what happened and what you want', 'What happened (cancelled, delayed, schedule change, your plans changed) and what do you want: rebook, change dates, or cancel?'),
      req(
        'refund_or_rebook',
        'refund or rebook',
        'If the airline cancelled or significantly changed the flight you are owed a cash refund, but accepting a rebooking or a voucher gives that up. Which do you want: cash refund, rebook, or rebook only if something good is available (and refund otherwise)? Is a travel credit/voucher ever OK?',
        { grants: true },
      ),
      req('acceptable', 'what you will accept instead', 'What will you accept instead: earliest and latest departure, other airports OK, max stops, partner airlines OK, seat or cabin minimum?', { grants: true }),
      opt('max_to_pay', 'most you will pay', "What's the most you'll pay in fare difference or change fees? (The caller never reads out card numbers; it will ask them to hold the new flight or send a payment link.)", { grants: true }),
      fromProfile('frequent_flyer_numbers', false),
      fromProfile('known_traveler_number', false),
      fromProfile('redress_number', false),
      fromProfile('phone'),
      fromProfile('email'),
    ],
  },
  {
    slug: 'general',
    name: 'Questions for a business',
    examples: 'hours, stock checks, quotes, "do you do X", order status',
    fields: [
      req('questions', 'what to find out', 'What exactly should the caller find out?'),
      fromProfile('full_name', false, { ask: 'What name should the caller give if asked?' }),
      fromProfile('phone', false),
      opt('order_number', 'order or account number', 'Is there an order or account number?'),
    ],
  },
];

/** The labels name fields go into a call's facts under (calls.ts writes each as "label: value"): every field filled from the saved full name. */
export const NAME_LABELS: ReadonlySet<string> = new Set(CATEGORIES.flatMap((c) => c.fields.filter((f) => f.profile === 'full_name').map((f) => f.label)));

export const CATEGORY_SLUGS = CATEGORIES.map((c) => c.slug) as [string, ...string[]];
export const categoryBySlug = (slug: string) => CATEGORIES.find((c) => c.slug === slug);

/**
 * Where the tools are served. Coding agents and custom connectors ('agents') get everything. The
 * app directories leave out the purchase tools (mcp/server.ts). ChatGPT's plugin directory also
 * forbids collecting restricted data (health information, government identifiers, account
 * secrets), so on 'chatgpt' the categories about it are gone and the remaining categories never ask
 * for or share those fields; Claude's connector directory allows it once declared, so 'claude'
 * keeps every category.
 */
export type Surface = 'agents' | 'chatgpt' | 'claude';

export interface Catalog {
  categories: Category[];
  slugs: [string, ...string[]];
  profileKeys: ProfileKey[];
  bySlug: (slug: string) => Category | undefined;
}

function buildCatalog(categories: Category[], profileKeys: ProfileKey[]): Catalog {
  return { categories, slugs: categories.map((c) => c.slug) as [string, ...string[]], profileKeys, bySlug: (slug) => categories.find((c) => c.slug === slug) };
}

const restrictedField = (f: IntakeField) => Boolean(f.sensitive || (f.profile && PROFILE_FIELDS[f.profile].restricted));

const FULL = buildCatalog(CATEGORIES, Object.keys(PROFILE_FIELDS) as ProfileKey[]);
const CATALOGS: Record<Surface, Catalog> = {
  agents: FULL,
  claude: FULL,
  chatgpt: buildCatalog(
    CATEGORIES.filter((c) => !c.restricted).map((c) => ({ ...c, fields: c.fields.filter((f) => !restrictedField(f)) })),
    (Object.keys(PROFILE_FIELDS) as ProfileKey[]).filter((k) => !PROFILE_FIELDS[k].restricted),
  ),
};

export const catalog = (surface: Surface): Catalog => CATALOGS[surface];

export type Profile = Partial<Record<ProfileKey, string>>;

/** The first name the caller introduces itself with ("Hi, I'm Sam, Alex's assistant"), or null: by default it has none. */
export const assistantNameOf = (profile: Profile) => profile.assistant_name || null;

/** The accent or dialect the caller holds on every call ("Austrian German"), or null for its voice's own. */
export const accentOf = (profile: Profile) => profile.accent?.trim() || null;

const isVoice = (v: string): v is Voice => (VOICES as readonly string[]).includes(v);

/** The voice the caller speaks with on every call the account places or answers, unless a call picks its own. */
export const voiceOf = (profile: Profile): Voice => {
  const saved = profile.voice?.trim().toLowerCase() ?? '';
  return isVoice(saved) ? saved : DEFAULT_VOICE;
};

/** What answered calls may do and accept without asking the owner, e.g. take collect calls from jails; null for just taking messages. */
/**
 * An accent as agents write it, reduced to letters: "Greek (Athens)" or "Athenian Greek." is
 * "Greek Athens" or "Athenian Greek". Tassos's agent was refused three times for punctuation.
 */
export const normalizeAccent = (v: string) => v.replace(/[^\p{L}' -]+/gu, ' ').replace(/\s+/g, ' ').trim();

/** A caller name as agents write it, reduced to letters ("Ava." is "Ava"). */
export const normalizeName = (v: string) => normalizeAccent(v);

export const answeringInstructionsOf = (profile: Profile) => profile.answering_instructions?.trim() || null;

/** How to say the owner's name ("ah-MEER tah-ree-GAHT"), or null to say it as written. */
export const namePronunciationOf = (profile: Profile) => profile.name_pronunciation?.trim() || null;

export interface Resolved {
  /** Every known field, labelled, in intake order: what the caller may share. */
  known: { key: string; label: string; value: string; profile?: ProfileKey; sensitive?: boolean; grants?: boolean }[];
  missing: IntakeField[];
  invalid: { field: IntakeField; problem: string }[];
}

const isSelfPay = (v: string | undefined) => Boolean(v && /self[\s-]?pay|no insurance|uninsured|cash/i.test(v));

/** Profile fields about how the caller speaks and answers: the call carries them itself, not as facts. */
const CALL_STYLE: ReadonlySet<ProfileKey> = new Set(['name_pronunciation', 'assistant_name', 'accent', 'voice', 'answering_instructions']);

/**
 * The rest of the owner's saved profile, for a call they make for themselves. A category asks only
 * for what it needs, but reps verify identity with whatever they like: David Aviles's Kaiser billing
 * call (a general call) was asked for the date of birth he had saved, and the caller didn't have it.
 * Only the keys this surface may share (catalog), and only values that still pass their check.
 */
export function savedContext(profile: Profile, keys: readonly ProfileKey[], intake: Resolved): Resolved['known'] {
  const used = new Set(intake.known.map((k) => k.profile ?? k.key));
  return keys
    .filter((key) => !CALL_STYLE.has(key) && !used.has(key))
    .map((key) => ({ key, value: profile[key]?.trim() ?? '' }))
    .filter(({ key, value }) => value && !PROFILE_FIELDS[key].check?.(value))
    .map(({ key, value }) => ({ key, label: PROFILE_FIELDS[key].label, value, profile: key }));
}

/** Fill a category's fields from the call's details, then the profile; report what is missing or malformed. */
export function resolveIntake(category: Category, details: Record<string, string>, profile: Profile): Resolved {
  const out: Resolved = { known: [], missing: [], invalid: [] };
  const selfPay = isSelfPay(details.insurance_carrier ?? profile.insurance_carrier) || isSelfPay(details.dental_insurance_carrier ?? profile.dental_insurance_carrier);
  const valueOf = (f: IntakeField) => (details[f.key] ?? (f.profile ? (details[f.profile] ?? profile[f.profile]) : undefined))?.trim();
  const satisfiedGroups = new Set(category.fields.filter((f) => f.anyOf && valueOf(f)).map((f) => f.anyOf));
  const reportedGroups = new Set<string>();
  for (const f of category.fields) {
    const value = valueOf(f);
    if (!value) {
      if (!f.required || (f.unlessSelfPay && selfPay)) continue;
      if (f.anyOf) {
        if (satisfiedGroups.has(f.anyOf) || reportedGroups.has(f.anyOf)) continue;
        reportedGroups.add(f.anyOf);
      }
      out.missing.push(f);
      continue;
    }
    const problem = f.check?.(value) ?? (f.profile ? PROFILE_FIELDS[f.profile].check?.(value) : null);
    if (problem) out.invalid.push({ field: f, problem });
    else out.known.push({ key: f.key, label: f.label, value, ...(f.profile ? { profile: f.profile } : {}), ...(f.sensitive ? { sensitive: true } : {}), ...(f.grants ? { grants: true } : {}) });
  }
  return out;
}

/** "one of: a, b" for a group's first field, so the agent knows any of them will do. */
function alternatives(category: Category, f: IntakeField): string {
  if (!f.anyOf) return '';
  const others = category.fields.filter((g) => g.anyOf === f.anyOf && g.key !== f.key).map((g) => g.key);
  return others.length ? ` (or instead: ${others.join(', ')})` : '';
}

/** The message an agent gets back when it tried to call too early: exactly what to ask. */
export function missingMessage(category: Category, r: Resolved, forSomeoneElse: string | null = null, tool = 'call4me_place_call'): string {
  // The kind goes in brackets: "a questions for a business call" (Dec 20) was its name between "a" and "call".
  const lines = [`Not calling yet: this call (${category.name.toLowerCase()}) needs more information from the user. Ask them (in one message), then call ${tool} again with the answers in "details":`];
  for (const f of r.missing) lines.push(`- ${f.key}${alternatives(category, f)}: ${f.ask}`);
  for (const { field, problem } of r.invalid) lines.push(`- ${field.key}: ${problem}`);
  if (forSomeoneElse) {
    lines.push(`This call is for ${forSomeoneElse}, not the profile's owner, so nothing from the saved profile is used: ask for ${forSomeoneElse}'s own details. Don't save them to the profile. (If the call is for the user, pass on_behalf_of exactly as their profile full_name.)`);
    return lines.join('\n');
  }
  const profileKeys = [...r.missing, ...r.invalid.map((i) => i.field)].map((f) => f.profile).filter(Boolean);
  if (profileKeys.length) lines.push(`These details can be used for this call without saving a profile. Offer to save reusable details (${[...new Set(profileKeys)].join(', ')}) with call4me_save_profile only with the user's agreement.`);
  return lines.join('\n');
}

/**
 * A phone number from any country, written its local way or with its country code: 7 to 15 digits.
 * A business is given it as written, and ringing the user onto a call checks it can be dialed when
 * it rings (ringablePhone). Ten digits were required before, which refused most of the world's
 * numbers written the local way: Cesar's, among them (Dec 7).
 */
function phoneProblem(phone: string): string | null {
  const digits = phone.replace(/\D/g, '').length;
  return /^\+?[\d\s()./-]+$/.test(phone) && digits >= 7 && digits <= 15 ? null : 'write just the number, with its country code if it is outside the US or Canada, e.g. +34 612 345 678';
}

/** Month names, accents dropped, in the languages our callers speak: English, Spanish, French, Portuguese, German, Italian. */
const MONTH_NAMES: string[][] = [
  ['january', 'enero', 'janvier', 'janeiro', 'januar', 'gennaio'],
  ['february', 'febrero', 'fevrier', 'fevereiro', 'februar', 'febbraio'],
  ['march', 'marzo', 'mars', 'marco', 'marz', 'maerz'],
  ['april', 'abril', 'avril', 'aprile'],
  ['may', 'mayo', 'mai', 'maio', 'maggio'],
  ['june', 'junio', 'juin', 'junho', 'juni', 'giugno'],
  ['july', 'julio', 'juillet', 'julho', 'juli', 'luglio'],
  ['august', 'agosto', 'aout'],
  ['september', 'septiembre', 'setiembre', 'septembre', 'setembro', 'settembre'],
  ['october', 'octubre', 'octobre', 'outubro', 'oktober', 'ottobre'],
  ['november', 'noviembre', 'novembre', 'novembro'],
  ['december', 'diciembre', 'decembre', 'dezembro', 'dezember', 'dicembre'],
];

/** The month (1-12) a word names, in full or cut to three letters or more ("Mar", "sept", "dic"), or null. */
function monthNamed(word: string): number | null {
  if (word.length < 3) return null;
  const months = MONTH_NAMES.flatMap((names, i) => (names.some((name) => name.startsWith(word)) ? [i + 1] : []));
  return months.length === 1 ? months[0] : null;
}

/**
 * A full date of birth, written any way people write one: 1990-03-14, 14/03/1990 (day first, as
 * most of the world writes it), 03/14/1990 (the US), 14.03.1990, "14 March 1990", "March 14, 1990",
 * "14 de marzo de 1990". A two-digit year is in the last hundred years. Nothing is rewritten: the
 * caller reads the date as the user wrote it. The year is required, and the day and month must make
 * a real date. Date.parse took only the US forms, and the example it answered with, 1990-03-14,
 * read to Cesar as "a very uncommon format" (Dec 7).
 */
export function parseDate(v: string): Date | null {
  const tokens = v.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/\d+|\p{L}+/gu) ?? [];
  const numbers = tokens.filter((t) => /^\d+$/.test(t));
  const named = tokens.map(monthNamed).find((m) => m !== null) ?? null;
  // The year is the first four-digit number ("March 9, 1990 (03/09/1990)" is the first date), else
  // two digits where a year goes: after the day ("14 Mar 90") or after day and month ("3/4/90").
  const four = numbers.findIndex((n) => n.length === 4);
  const at = four >= 0 ? four : named ? 1 : 2;
  const digits = numbers[at];
  if (!digits || (four < 0 && digits.length !== 2)) return null;
  const short = Number(digits);
  const year = digits.length === 4 ? short : short + (short <= new Date().getUTCFullYear() % 100 ? 2000 : 1900);
  const part = (i: number) => (numbers[i]?.length <= 2 ? Number(numbers[i]) : NaN);
  if (named) return realDate(year, named, at > 0 ? part(at - 1) : part(at + 1));
  // Year first (1990-03-14) is year, month, day; otherwise day and month come in either order.
  if (at === 0) return realDate(year, part(1), part(2));
  if (at !== 2) return null;
  return realDate(year, part(0), part(1)) ?? realDate(year, part(1), part(0));
}

/** The date, if the day exists in that month and it is between 1901 and today. */
function realDate(year: number, month: number, day: number): Date | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  const exists = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return exists && year > 1900 && date.getTime() <= Date.now() ? date : null;
}
