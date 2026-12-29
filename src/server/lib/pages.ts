/**
 * Social preview metadata for every page: the sentence shown under a shared link
 * and the 1200x630 card at /og/<card>.png. Read by the layout (tags) and the
 * /og route (images), so a page and its card never drift apart.
 */
import type { OgCard } from './og-card';
import type { JsonLdNode } from './entity';
import { COMPANIES } from '../../content/companies';

export const SITE = 'https://call4.me';

/** call4me's listing in ChatGPT's plugin directory: install and sign in, no server URL to type. */
export const CHATGPT_PLUGIN_URL = 'https://chatgpt.com/plugins/plugin_asdk_app_6abdec89d46c81919cda058ca9f62cb8';

/** Copyable Google Sheet with the tested call4me for Instinct Apps Script bridge. */
export const INSTINCT_TEMPLATE_SHEET = 'https://docs.google.com/spreadsheets/d/1Cmw3-8OFcxcEefK-UziGiDtvKTOVIYUBDXtk-IaUfTM/copy';

/** Go straight to the page an anonymous visitor can open, keeping the destination after sign-in. */
export const accountPath = (signedIn: boolean) => signedIn ? '/account' : '/login?next=/account';
export const SITE_TITLE = 'Call for me: an AI that makes phone calls for you | call4me';
export const SITE_DESCRIPTION = 'Let AI call for you: call4me phones businesses, books appointments and waits on hold, then patches you in. Works in ChatGPT, Claude Code and Codex.';
/** What call4me is, why to pick it and what you get, in one sentence: the home page h1 and the description in its structured data. */
export const SITE_PITCH = "call4me is an AI assistant that makes phone calls for you from ChatGPT, Claude or Codex, booking appointments and waiting on hold so you don't have to.";

export interface PageMeta {
  /** Sentence shown under the link on Slack, Discord, X, Signal, iMessage, LinkedIn. */
  description: string;
  /** Card file under /og/, e.g. "mcp" for /og/mcp.png. */
  card: string;
  /** The page's canonical path (pages with an id pass their own to the layout). */
  path: string;
  /** Private or transactional pages should be followed but not shown in search results. */
  noindex?: boolean;
}

/**
 * Per-render overrides for pages whose preview depends on their content (blog posts): the
 * description, a site-relative preview image, and the article tags and structured data.
 */
export interface PageOverride {
  description?: string;
  /** Site-relative preview image, e.g. /og/blog/<slug>.png; defaults to the page's card. */
  image?: string;
  imageAlt?: string;
  type?: 'website' | 'article';
  /** ISO timestamps for article:published_time / modified_time. */
  published?: string;
  modified?: string;
  /** The page's own schema.org nodes; the layout adds the shared ones and serializes the graph (lib/entity.ts pageGraph). */
  jsonLd?: JsonLdNode[];
}

export const PAGES = {
  home: { description: SITE_DESCRIPTION, card: 'site', path: '/' },
  examples: { description: 'listen to real call4me calls: dinner reservations, a dentist reschedule, a junk removal quote, and more. original voices and full transcripts.', card: 'examples', path: '/examples' },
  aiCallAssistant: { description: 'call4me is an AI call assistant that phones businesses for you: it books appointments, asks questions, waits on hold and patches you in when a person answers.', card: 'assistant', path: '/ai-call-assistant' },
  callBusinesses: { description: 'yes, there are apps that make phone calls for you. call4me calls businesses from ChatGPT, Claude or Codex: bookings, quotes, holds and customer service.', card: 'businesses', path: '/app-that-calls-businesses-for-you' },
  holdForMe: { description: 'call4me is an AI that waits on hold for you: it calls the company, gets through the phone menu and the queue, and rings you when a person picks up.', card: 'holdforme', path: '/hold-for-me' },
  doctorAppointment: { description: 'call4me is an AI that calls your doctor or dentist to book the appointment, then brings back the confirmed day and time. Hear real recorded booking calls.', card: 'doctor', path: '/book-doctor-appointment' },
  cancelSubscription: { description: 'call4me is an AI that calls to cancel a subscription for you: it gets through the menu and hold, and patches you in when they want the account holder.', card: 'cancel', path: '/cancel-subscription' },
  restaurantReservation: { description: 'call4me is an AI that calls the restaurant to book your table, within the times you accept, and brings back the confirmation. Hear real reservation calls.', card: 'restaurant', path: '/book-restaurant-reservation' },
  customerService: { description: 'call4me is an AI that calls customer service for you: it gets through the phone tree and the hold, talks to the rep, and patches you in when needed.', card: 'customerservice', path: '/call-customer-service' },
  negotiateBills: { description: 'AI bill negotiation by phone: call4me calls your internet, TV, phone or hospital bill line to ask for a lower bill. Per-minute price, no cut of savings.', card: 'bills', path: '/negotiate-bills' },
  disputeCharge: { description: 'call4me is an AI that calls your bank to dispute a charge: it gets through the phone tree to the disputes team. From 5 recorded bank calls.', card: 'dispute', path: '/dispute-a-charge' },
  phoneAnxiety: { description: 'Hate calling businesses? call4me is an AI that makes the call for you. Plus what helps with phone anxiety: scripts, practice, and which calls to hand off.', card: 'anxiety', path: '/phone-anxiety' },
  getQuotes: { description: 'call4me is an AI that calls multiple businesses to get quotes for you: apartment rentals, car out-the-door prices, tires, home services, vets and venues. Pay per minute, no subscription.', card: 'quotes', path: '/get-quotes' },
  internationalCalls: { description: 'call4me is an AI that makes international and foreign-language phone calls for you: calls the UK, Europe, Japan, the UAE and more in the local language from your free US number.', card: 'international', path: '/international-ai-calls' },
  travelCalls: { description: 'call4me is an AI that calls airlines, hotels and rental car companies for you: flight changes, delay refunds, baggage desks, hotel requests and rental extensions.', card: 'travel', path: '/call-airline-or-hotel' },
  checkStoreStock: { description: 'call4me is an AI that calls stores to check if an item is in stock and ask staff to hold it for pickup. Built from 293 real stock-check calls.', card: 'stock', path: '/check-store-stock' },
  pharmacyCalls: { description: 'call4me is an AI that calls pharmacies to check if your prescription is in stock, transfer a prescription, or follow up on a stalled review. Optional zero data retention.', card: 'pharmacy', path: '/call-pharmacy' },
  students: { description: 'free call4me credits for students: an AI assistant that makes phone calls for you, built for students the phone gets in the way of. approved by hand.', card: 'students', path: '/students' },
  companies: { description: `Customer service phone numbers for ${COMPANIES.length} companies, each with a real recorded call, the route we tried and whether we reached a person.`, card: 'companies', path: '/companies' },
  holdTimes: { description: `Recorded customer service call results from ${COMPANIES.length} companies, with measured hold times, outcomes and the route we tried. Free CSV and JSON.`, card: 'holdtimes', path: '/hold-times' },
  superintelligenceCalling: { description: 'Compare personal superintelligence phone calling tools: Muse, Grok Bot, Instinct and Pine. Recorded calls, source evidence and a free CSV and JSON dataset.', card: 'superintelligence', path: '/superintelligence-calling-index' },
  angryFunny: { description: 'real call4me calls where the other end got mad, suspicious, or just done.', card: 'examples', path: '/angry-funny', noindex: true },
  voices: { description: 'hear every call4me caller voice (marin, cedar, gleam, meridian, vesper, willow) saying the same line at phone quality, and how to pick one for your calls.', card: 'voices', path: '/voices' },
  mcp: { description: 'call4me is a remote MCP server for making phone calls at https://call4.me/mcp. install it in claude code, codex, claude desktop, claude.ai, chatgpt, muse, or grok bot with one prompt.', card: 'mcp', path: '/mcp' },
  login: { description: 'sign in to call4me with google, x, or an emailed link to load credits and connect your AI agent.', card: 'login', path: '/login', noindex: true },
  account: { description: 'your call4me balance, monthly reload, key, and every call with its transcript.', card: 'account', path: '/account', noindex: true },
  sms: { description: 'Choose optional call4me text alerts for call questions and phone number renewals.', card: 'account', path: '/sms', noindex: true },
  smsMe: { description: 'Opt in to call4me texts on your own phone: texts your AI agent sends you from your call4me texting number.', card: 'account', path: '/sms/me', noindex: true },
  call: { description: 'the outcome and transcript of a call call4me made for you.', card: 'call', path: '/account', noindex: true },
  welcome: { description: 'credits loaded. copy the prompt into your agent and it installs call4me itself.', card: 'welcome', path: '/welcome', noindex: true },
  key: { description: 'a new call4me key and the prompt that installs it in your agent.', card: 'key', path: '/account', noindex: true },
  consent: { description: 'let an AI agent make phone calls from your call4me account.', card: 'connect', path: '/oauth/consent', noindex: true },
  instinct: { description: 'call4me for Instinct: the tested Google Sheets bridge with a copyable Apps Script template, plus the Vault sign-in route for reading your call4me account page.', card: 'site', path: '/instinct', noindex: true },
  rules: { description: 'what call4me will and will not call for: bookings, appointments, questions for a business. no telemarketing, no pretending to be you.', card: 'rules', path: '/rules' },
  privacy: { description: 'what call4me stores (your email, balance history, call briefs, outcomes, transcripts) and what it never records.', card: 'privacy', path: '/privacy' },
  about: { description: 'about call4me, the phone for your AI agent: what it does, who builds it (Nick Khami, a y combinator founder), and where it has been covered.', card: 'about', path: '/about' },
  pricing: { description: 'AI phone call app pricing: call4me costs $0.25 a minute from pickup, half that on hold, credits from $10, no subscription. Compared with Callio, Voyp, Mitra and Pine.', card: 'pricing', path: '/pricing' },
  support: { description: 'help with call4me: credits and the monthly reload, a call that went wrong, connecting your agent, and deleting your account. email me@call4.me.', card: 'support', path: '/support' },
  terms: { description: 'call4me terms: prepaid credits that never expire, call time includes menus and holds, unanswered calls free, monthly reload you can stop anytime.', card: 'terms', path: '/terms' },
  blog: { description: 'notes from call4me on AI agents that make phone calls for you: what they are good at, how they sound, and what changed.', card: 'blog', path: '/blog' },
  blogArchive: { description: 'every post on the call4me blog, by month: real recorded calls to businesses, phone trees, what to say, and what AI phone agents can do.', card: 'blog', path: '/blog/archive' },
  message: { description: SITE_DESCRIPTION, card: 'site', path: '/', noindex: true },
} satisfies Record<string, PageMeta>;

export type PageKey = keyof typeof PAGES;

/** The card image behind each /og/<name>.png. */
export const CARDS: Record<string, OgCard> = {
  holdtimes: { title: 'customer service hold times, measured', subtitle: `Recorded call results across ${COMPANIES.length} companies, with measured hold times and source recordings`, footer: 'open dataset · call4.me/hold-times' },
  superintelligence: { title: 'Can your superintelligence make a phone call?', subtitle: 'Muse, Grok Bot, Instinct and Pine. Calling tools, recorded evidence and an open dataset.', footer: 'Superintelligence Calling Index · call4.me' },
  examples: { title: 'listen to real calls', subtitle: 'hear the agent ask questions and get things done before you buy', footer: 'original voices · edited excerpts · transcripts' },
  assistant: { title: 'an AI call assistant that makes phone calls for you', subtitle: 'books appointments, asks questions, waits on hold, and patches you in', footer: 'free US number · prepaid credits from $10' },
  businesses: { title: 'an app that makes phone calls for you', subtitle: 'bookings, quotes, holds and customer service, from ChatGPT, Claude or Codex', footer: 'real recorded calls · call4.me' },
  holdforme: { title: 'an AI that waits on hold for you', subtitle: 'it gets through the phone menu and the queue, and rings you when a person picks up', footer: 'timed on real recorded calls · call4.me/hold-for-me' },
  doctor: { title: 'an AI that calls your doctor or dentist', subtitle: 'it books the appointment and brings back the confirmed day and time', footer: 'real recorded booking calls · call4.me' },
  cancel: { title: 'an AI that calls to cancel a subscription', subtitle: 'it gets through the menu and hold, and patches you in for the account holder step', footer: 'real recorded calls · call4.me' },
  restaurant: { title: 'an AI that calls the restaurant for you', subtitle: 'it books the table within the times you accept and brings back the confirmation', footer: 'real recorded reservation calls · call4.me' },
  customerservice: { title: 'an AI that calls customer service for you', subtitle: 'it gets through the phone tree and the hold, then talks to the rep or patches you in', footer: 'timed at real companies · call4.me' },
  bills: { title: 'AI bill negotiation that calls to lower your bills', subtitle: 'hospital, internet, TV and phone: it asks for the discounts, promotions and payment plans', footer: 'real recorded billing calls · call4.me' },
  anxiety: { title: 'phone anxiety: an AI can make the calls you hate', subtitle: 'hand off the whole call, listen in, or get rung when a person picks up', footer: 'scripts and what helps · call4.me/phone-anxiety' },
  dispute: { title: 'an AI that calls your bank to dispute a charge', subtitle: 'it gets through the phone tree to the disputes team, and patches you in to verify', footer: '5 recorded bank calls · call4.me' },
  quotes: { title: 'an AI that calls businesses to get quotes for you', subtitle: 'apartments, cars, tires, contractors, vets and venues, called in parallel with no subscription', footer: 'real recorded quote calls · call4.me/get-quotes' },
  international: { title: 'international and foreign-language AI phone calls', subtitle: 'call businesses in the UK, Europe, Japan, the UAE and more, in their own language', footer: 'no US-only phone lock · call4.me/international-ai-calls' },
  travel: { title: 'an AI that calls airlines, hotels and rental cars', subtitle: 'flight changes, delay refunds, baggage desks, hotel requests and rental extensions', footer: 'real recorded travel calls · call4.me/call-airline-or-hotel' },
  stock: { title: 'an AI that calls stores to check stock and hold items', subtitle: 'asks a person to check the shelf and set it aside under your name', footer: '293 real stock-check calls · call4.me/check-store-stock' },
  pharmacy: { title: 'an AI that calls pharmacies to check prescription stock', subtitle: 'calls around for shortage medications, prescription transfers and stalled reviews', footer: 'optional zero data retention · call4.me/call-pharmacy' },
  students: { title: "we'll make the call", subtitle: 'free call credits for students. appointments, pharmacies, customer service, waiting on hold.', footer: '$10 free for students · approved by hand' },
  companies: { title: 'customer service numbers we called', subtitle: 'a real recorded call to each one, and how long it took to reach a person', footer: 'airlines · banks · telecom · insurance · subscriptions' },
  voices: { title: 'hear every caller voice', subtitle: 'the same line in each voice, recorded at phone quality', footer: 'marin · cedar · gleam · meridian · vesper · willow' },
  site: { title: 'book dinners, doctor appointments, call dealerships', subtitle: 'one prompt installs it in claude code, codex, claude desktop, or chatgpt', footer: 'prepaid credits from $10' },
  mcp: { title: 'the MCP server that makes phone calls', subtitle: 'one prompt installs it in claude code, codex, claude desktop, claude.ai, chatgpt, muse, and grok bot', footer: 'remote MCP · call4.me/mcp' },
  login: { title: 'sign in', subtitle: 'with google, x, or email, to load credits and connect your agent', footer: 'no passwords' },
  account: { title: 'my account', subtitle: 'balance, monthly reload, your key, and every call with its transcript', footer: 'private to you' },
  call: { title: 'a call call4me made', subtitle: 'the outcome and the full transcript', footer: 'private to the account that placed it' },
  welcome: { title: "you're in", subtitle: 'copy the prompt into your agent and it installs call4me itself', footer: 'credits never expire' },
  key: { title: 'a new key', subtitle: 'and the prompt that installs it in your agent', footer: 'shown once' },
  connect: { title: 'connect your agent', subtitle: 'let an AI agent make phone calls from your call4me account', footer: 'you approve each agent that connects' },
  rules: { title: 'rules', subtitle: 'bookings, appointments, questions for a business. nothing else.', footer: 'the caller calls for you; it never claims to be you' },
  privacy: { title: 'privacy', subtitle: 'what call4me stores, and why it never records call audio', footer: 'payments handled by stripe' },
  about: { title: 'about call4me', subtitle: 'the phone for your AI agent, and who builds it', footer: 'built by Nick Khami · call4.me' },
  pricing: { title: 'call4me pricing', subtitle: 'per minute from pickup, half price on hold, free when nobody answers', footer: 'prepaid credits from $10 · no subscription' },
  support: { title: 'support', subtitle: 'credits, calls that went wrong, connecting your agent, deleting your account', footer: 'email me@call4.me' },
  terms: { title: 'terms', subtitle: 'prepaid credits that never expire. unanswered calls are free.', footer: 'call time includes menus and holds' },
  blog: { title: 'call4me blog', subtitle: 'notes on AI agents that make phone calls for you', footer: 'by @skeptrune · new posts by email or atom feed' },
};
