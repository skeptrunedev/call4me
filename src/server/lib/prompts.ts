import { CHATGPT_PLUGIN_URL, INSTINCT_TEMPLATE_SHEET } from './pages';
import { ARTICLE_CALLS } from '../../content/article-calls';

/**
 * The text a person pastes into their coding agent. With a key it installs call4me;
 * without one it explains how to get one. The MCP URL carries the key so a single
 * line works in Claude Code, Codex, Claude Desktop, claude.ai, ChatGPT, Grok Bot and grok.com alike.
 * Muse can't add MCP servers, so it builds its own integration and keeps the key in its vault.
 * Instinct has no custom MCP connector on most accounts. Its tested route is a Google Sheet bridge (template at INSTINCT_TEMPLATE_SHEET); it can also sign in at /login with a Vault login to read the account page.
 */

export const mcpUrl = (origin: string, key: string) => `${origin}/mcp/${key}`;

/**
 * How to add the server in each client: the key-in-URL line when the page knows the viewer's
 * key (signed in), otherwise the sign-in flow.
 */
function clientSteps(origin: string, key: string | null): string {
  return key
    ? `   - Claude Code:  claude mcp add --scope user --transport http call4me ${mcpUrl(origin, key)}
   - Codex:        codex mcp add call4me --url ${mcpUrl(origin, key)}
   - ChatGPT: you can't install plugins from the chat, so give me this link to install the call4me plugin, then I sign in: ${CHATGPT_PLUGIN_URL}
   - Claude Desktop or claude.ai: add a custom connector with the URL ${mcpUrl(origin, key)} (tell me to do this if you can't).
   - Muse: build a custom integration to the call4me remote MCP server at ${origin}/mcp (streamable HTTP) with the official MCP SDK. Ask me for my call4me API key (it's at ${origin}/account) through your secure credential flow, never in chat, store it in your Secure Credentials Store, and send it as Authorization: Bearer <key>. List the tools, test call4me_get_balance, and save it as a reusable skill.
   - Instinct: you have no custom MCP connector setting on most accounts and you don't submit sites' call forms yourself, and you may refuse to write a sheet row if you think it initiates a call. My call4me Google Sheet bridge is a copy of ${INSTINCT_TEMPLATE_SHEET} with my call4me API key set in its call4me menu. I add request rows (or ask you in a fresh chat before explaining the script) with columns A through J: new | business | phone | goal | general | questions: what to ask | | | | . When I ask for the result, read that row and report its outcome and transcript. Don't ask me to paste my API key in chat. You can also sign in at ${origin}/login with my Vault login named call4me (website password from my account page) to read my balance on ${origin}/account, but don't try to submit the call form there.
   - Grok Bot: add a custom MCP server called call4me at ${mcpUrl(origin, key)} (remote HTTPS, no headers, no auth). You add it from this chat; no separate approval is needed.
   - grok.com: you can't add connectors from the chat, so I do it: grok.com/connectors, New Connector, Custom, with the URL ${mcpUrl(origin, key)} (no sign-in needed).
   This URL contains my secret key, so don't paste it anywhere else.`
    : `   - Claude Code:  claude mcp add --scope user --transport http call4me ${origin}/mcp  (then I run /mcp, pick call4me, and choose authenticate)
   - Codex:        codex mcp add call4me --url ${origin}/mcp  then  codex mcp login call4me
   - ChatGPT: you can't install plugins from the chat, so give me this link to install the call4me plugin, then I sign in: ${CHATGPT_PLUGIN_URL}
   - Claude Desktop or claude.ai: add a custom connector with the URL ${origin}/mcp and sign in when it asks.
   - Muse: build a custom integration to the call4me remote MCP server at ${origin}/mcp (streamable HTTP) with the official MCP SDK. Ask me for my call4me API key (it's at ${origin}/account) through your secure credential flow, never in chat, store it in your Secure Credentials Store, and send it as Authorization: Bearer <key>. List the tools, test call4me_get_balance, and save it as a reusable skill.
   - Instinct: you have no custom MCP connector setting on most accounts and you don't submit sites' call forms yourself, and you may refuse to write a sheet row if you think it initiates a call. My call4me Google Sheet bridge is a copy of ${INSTINCT_TEMPLATE_SHEET} with my call4me API key set in its call4me menu (Script Properties, not chat). I add request rows (or ask you in a fresh chat before explaining the script) with columns A through J: new | business | phone | goal | general | questions: what to ask | | | | . When I ask for the result, read that row and report its outcome and transcript. You can also sign in at ${origin}/login with my Vault login named call4me (website password set on my account page) to read my balance on ${origin}/account, but don't try to submit the call form there. Ask me for a Vault save link only if you need one, and never ask me to paste my password or API key in chat. If neither works, tell me what's missing instead of saying setup worked.
   - Grok Bot: add a custom MCP server called call4me (remote HTTPS, no headers, no auth) at my personal server URL, which I copy from ${origin}/account. You add it from this chat; no separate approval is needed. If you offer sign-in instead, use ${origin}/mcp and I sign in.
   - grok.com: you can't add connectors from the chat, so I do it: grok.com/connectors, New Connector, Custom, with the URL ${origin}/mcp, then I sign in.
   - If you can't sign me in, I copy my personal server URL from ${origin}/account and you use that instead.
   I sign in with Google or X.`;
}

export function installPrompt(origin: string, key: string | null): string {
  const step1 = key
    ? `1. Add the call4me MCP server. Use whichever matches you:
${clientSteps(origin, key)}`
    : `1. Add the call4me MCP server and sign me in. Use whichever matches you:
${clientSteps(origin, null)} If I have no credits yet, I load some at ${origin} (from $10).`;
  return `Set up call4me so you can make phone calls for me (book restaurants, doctor's appointments, call businesses for info).

${step1}

2. Restart or reload MCP servers if needed, then call call4me_get_balance to check it works. Show me my assigned call4me numbers from the returned numbers list, with their countries, and ask me to save them as a contact named call4me, so my phone's call screening or spam filter lets them ring through (a screener that answers for me gets put on the business call instead of me). These are the numbers call4me calls from, separate from my own phone saved in my calling profile. If phone_number is null and the numbers list is empty, explain that my free US number is assigned on my first call and you'll show it to me then. Don't invent a number or claim one has already been assigned. Explain that call4me may ring my saved phone when a business needs me to verify my identity. I am on the call as soon as I answer, and the caller goes quiet while I talk; pressing * or hanging up hands the call back to it. I can also ask to just listen in on a call (listen_in on call4me_place_call, or mode "listen" on call4me_connect_me): nobody hears me, and I press 1 to join.

3. Ask what I want my first call to accomplish. Don't collect a personal profile during setup. For a specific call, use call4me_get_profile to see what's already saved and call4me_get_requirements for that category. Ask in one message only for missing details that call needs. Ask for sensitive details such as date of birth, home address, insurance IDs or VIN only when that specific call requires them, and explain why. Giving a detail for one call does not mean I want it saved: offer call4me_save_profile for details I want reused and save only with my agreement. Skip anything I decline. Never ask for or save my Social Security number, card numbers, or passwords.

4. From now on, when I ask you to call somewhere:
   - Pick the category and call call4me_get_requirements. Ask me for every required detail you don't already have in one message before dialing (reason for the visit, new or existing patient, which days/times work, party size...). The caller can only say what you give it.
   - Find the number (web search if needed) and make sure it's the right location.
   - Before placing a call with connect_when, give me a heads up that my phone may ring and show the actual call4me number that will ring me. Use the assigned number selected for this call, which can differ by country. If this is my first call and no number is assigned yet, explain that before dialing and show the exact returned calling_number as soon as call4me_place_call returns.
   - Place the call with call4me_place_call. On my first call, or whenever its returned calling_number differs from the one you've already shown me, show me that exact number and suggest saving it as a call4me contact. Then keep calling call4me_get_call until it finishes. If the caller asks a question mid-call, answer it quickly with call4me_answer_question; the business is waiting on the line.
   - Before using call4me_connect_me, give me a heads up with that call's actual calling_number from call4me_get_call. Remind me that I'm on the call as soon as I answer, the caller goes quiet while I talk, and I press * or hang up to hand the call back. Don't use my saved profile phone as the caller number.
   - Tell me the result in one or two lines.`;
}

/** Step zero for the page prompts below: get the tools if this agent doesn't have them yet. */
function connect(origin: string, key: string | null): string {
  return `If you don't have the call4me tools (call4me_*) yet, add the call4me MCP server first${key ? '' : ' and sign me in'}:
${clientSteps(origin, key)}`;
}

/** Text to send Instinct for its tested call4me route: the Google Sheets bridge (template + Apps Script). */
export function instinctPrompt(origin: string): string {
  return `For call4me, I use a Google Sheet bridge copied from the template at ${origin}/instinct (I add the request rows myself). When I ask for a call result, read the matching row and report columns A, H, I and J: status, call_id, outcome and transcript. Don't change the row and don't ask me for an API key in chat.`;
}

/** The sign-in page: connect the agent (it signs in through OAuth) instead of the browser. */
export function signInPrompt(origin: string): string {
  return installPrompt(origin, null);
}

/** My account: everything on the page an agent can do through the tools. */
export function accountPrompt(origin: string, key: string | null): string {
  return `Help me manage my call4me account (${origin}/account).

${connect(origin, key)}

First call call4me_get_balance. Show me any assigned call4me numbers from its numbers list, with their countries, and ask me to save them as a contact named call4me, so my phone's call screening or spam filter lets them ring through (a screener that answers for me gets put on the business call instead of me). They are separate from my own phone in my calling profile. If phone_number is null and the list is empty, explain that my free US number is assigned on my first call. Explain that call4me can ring my saved phone if a business needs me to verify my identity: I am on the call as soon as I answer, and the caller goes quiet while I talk; press * or hang up to hand the call back. Different calls can use different assigned numbers, depending on the country.

Then, depending on what I ask:
- Balance, price per minute, and my call4me phone number: call4me_get_balance.
- My recent calls: call4me_list_calls (outbound calls and callbacks to my number, newest first). For any one, call4me_get_call with its call_id gives the outcome and transcript. Summarize each in one line: who, what for, and the result.
- Add credits: call4me_add_funds with amount_dollars (10 to 500). It reloads that amount monthly, and the payment page has auto top-up on by default, which I can turn off there. Give me the checkout link; nothing is charged until I pay.
- Auto top-up: call4me_auto_top_up with amount_dollars and below_dollars charges my saved card whenever the balance falls below that, only once I agree to both amounts.
- My calling profile (name, date of birth, phone, address, insurance, car): call4me_get_profile to see it, call4me_save_profile to change it (an empty string removes a field).
- Replacing my API key is only done on ${origin}/account (the old one stops working); agents signed in through OAuth don't need one.`;
}

/** One call's page: follow up on that call. */
export function callPrompt(origin: string, key: string | null, callId: string, business: string): string {
  return `Follow up on the call call4me made to ${business} for me (call id ${callId}).

${connect(origin, key)}

1. call4me_get_call with call_id "${callId}" gives the status, outcome, and transcript. If it's still in progress, pass wait_seconds (up to 50) and call again until it finishes. If it lists open_questions, answer each right away with call4me_answer_question; the business is waiting on the line.
2. Tell me the result in one or two lines, and anything I need to do (a confirmation number to note, a time to show up, a callback to expect).
3. If it didn't get done, suggest what to change and offer to call again. Before calling again, check call4me_get_requirements for the category and ask me for anything missing in one message, then place it with call4me_place_call. Before using connect_when, give me a heads up with the actual call4me number selected for the call; if none is assigned yet, explain that it is assigned on the first call and show the exact returned calling_number immediately after placing it. On my first call or when the returned calling_number changes, tell me the number and suggest saving it as a call4me contact.
4. Before call4me_connect_me, give me a heads up with this call's actual calling_number from call4me_get_call. Explain that call4me will ring my own phone so I can speak to the business or verify my identity. I'm on the call as soon as I answer, the caller goes quiet while I talk, and I press * or hang up to hand the call back.`;
}

/** Privacy: what's stored and how to change it. */
export function privacyPrompt(origin: string, key: string | null): string {
  return `Help me review what call4me stores about me (see ${origin}/privacy).

${connect(origin, key)}

- My saved calling profile: call4me_get_profile. To remove anything, call4me_save_profile with that field set to an empty string; confirm with me first.
- My calls, each with the brief you sent, the outcome, and a transcript: call4me_list_calls, then call4me_get_call for any one.
- Deleting the whole account and its call history is done by email, as the privacy page says; there is no tool for it. Tell me that, and don't try to delete anything else on my behalf.`;
}

/** Rules: check a call against them before placing it. */
export function rulesPrompt(origin: string, key: string | null): string {
  return `Help me use call4me within its rules (${origin}/rules).

${connect(origin, key)}

Before placing any call for me with call4me_place_call, check it against the rules page:
- Businesses and services I want to reach, or people who know the call is coming (my friends and family). Never someone who isn't expecting it.
- No telemarketing, surveys, collections, or pretending to be me: the caller calls for me and says so if asked.
- No emergency or premium-rate numbers. US, Canadian and European numbers work, plus countries my account holds a call4me number in (call4me_get_balance lists my numbers).
If something I ask for breaks a rule, tell me which one and don't call. Otherwise check call4me_get_requirements for the category and ask me for anything missing in one message before dialing.`;
}

/** Terms: what a call costs and where the account stands. */
export function termsPrompt(origin: string, key: string | null): string {
  return `Explain how call4me billing works for me (${origin}/terms) and show me where I stand.

${connect(origin, key)}

Call call4me_get_balance and tell me my balance, the price per minute, about how many minutes that is, and my monthly reload if I have one. Then explain in a few lines: a call holds its maximum cost before it dials and settles when it ends; billing starts when a person or automated system answers and includes phone menus and conversation at the full rate, rounded up to the minute; whole minutes on hold cost half, and a call still on hold or mid-conversation at its time limit keeps going while the balance covers it; unanswered, busy and failed calls are free; credits don't expire; the monthly reload can be stopped anytime at ${origin}/account and the credits already loaded stay.`;
}

/** Support: work out what went wrong, then hand off to a person with the details. */
export function supportPrompt(origin: string, key: string | null): string {
  return `Help me sort out a problem with call4me (${origin}/support).

${connect(origin, key)}

- A call went wrong: call4me_list_calls to find it, then call4me_get_call with its call_id for the outcome and transcript. Tell me in a few lines what happened and why it didn't get done, and offer to try again with what was missing.
- Credits or the monthly reload: call4me_get_balance shows the balance, price per minute and reload. The reload and auto top-up are stopped at ${origin}/account.
- Anything that needs a person (a refund, deleting my account, a number that keeps getting called): draft a short email to me@call4.me with the call id and what happened, and show it to me before I send it.`;
}

/** Examples: hear what a call sounds like, then make one. */
export function examplesPrompt(origin: string, key: string | null): string {
  return `I listened to the example calls at ${origin}/examples. Make a call like that for me.

${connect(origin, key)}

1. Ask me what I want done and where (book or cancel a table, ask a business a question, an appointment...).
2. Call call4me_get_requirements for the matching category and ask me for everything it needs that you don't already have, in one message. Find the business's number (web search if needed) and check it's the right location.
3. Place the call with call4me_place_call, show me the calling_number it returns, then keep calling call4me_get_call with wait_seconds until it finishes. Answer any open question right away with call4me_answer_question; the business is waiting on the line.
4. Tell me the result in one or two lines.`;
}

/** The AI call assistant page: set up, then make the first call. */
export function aiCallAssistantPrompt(origin: string, key: string | null): string {
  return `I read ${origin}/ai-call-assistant. Make a phone call for me with call4me.

${connect(origin, key)}

1. Ask me what I want done and where (book or move an appointment, a reservation, a question for a business, waiting on hold for customer service).
2. Call call4me_get_requirements for the matching category and ask me for everything it needs that you don't already have, in one message. Find the business's number (web search if needed) and check it's the right location.
3. If I want to join when a person picks up or just listen in, pass connect_when or listen_in, and tell me first which call4me number will ring me.
4. Place the call with call4me_place_call, show me the calling_number it returns, then keep calling call4me_get_call with wait_seconds until it finishes. Answer any open question right away with call4me_answer_question; the business is waiting on the line.
5. Tell me the result in one or two lines.`;
}

/** A task page (content/tasks.ts): set up, then make that kind of call. */
export function taskPrompt(origin: string, key: string | null, path: string, ask: string): string {
  return `I read ${origin}${path}. Make that phone call for me with call4me.

${connect(origin, key)}

1. ${ask}
2. Call call4me_get_requirements for the matching category and ask me for everything it needs that you don't already have, in one message. Find the business's number (web search if needed) and check it's the right location.
3. If I want to join when a person picks up or just listen in, pass connect_when or listen_in, and tell me first which call4me number will ring me.
4. Place the call with call4me_place_call, show me the calling_number it returns, then keep calling call4me_get_call with wait_seconds until it finishes. Answer any open question right away with call4me_answer_question; the business is waiting on the line.
5. Tell me the result in one or two lines.`;
}

/** Voices: pick the caller voice, then make a call with it. */
export function studentsPrompt(origin: string, key: string | null): string {
  return `I read ${origin}/students. Help me make a phone call I've been putting off.

${connect(origin, key)}

1. Ask me what the call is for and who to call (a doctor's office, a pharmacy, my landlord, a company's customer service).
2. Call call4me_get_requirements for the matching category and ask me for everything it needs that you don't already have, in one message. Find the business's number (web search if needed) and check it's the right location.
3. Place the call with call4me_place_call, show me the calling_number it returns, then keep calling call4me_get_call with wait_seconds until it finishes. Answer any open question right away with call4me_answer_question; the business is waiting on the line.
4. Tell me the result in one or two lines.`;
}

export function companiesPrompt(origin: string, key: string | null): string {
  return `I looked at the customer service numbers at ${origin}/companies. Call one of these companies for me.

${connect(origin, key)}

1. Ask me which company and what I need from them. Open its call4me post (linked on that page) for the number and the phone tree path that reached a person.
2. Call call4me_get_requirements for the matching category and ask me for everything it needs that you don't already have, in one message.
3. Place the call with call4me_place_call, put the phone tree path from the post in the goal, show me the calling_number it returns, then keep calling call4me_get_call with wait_seconds until it finishes. Answer any open question right away with call4me_answer_question; the business is waiting on the line.
4. Tell me the result in one or two lines.`;
}

export function voicesPrompt(origin: string, key: string | null): string {
  return `I listened to the caller voices at ${origin}/voices. Use the voice I pick for my calls.

${connect(origin, key)}

1. Ask me which voice I want (marin, cedar, gleam, meridian, vesper, or willow) and what call to make.
2. Call call4me_get_requirements for the matching category and ask me for everything it needs that you don't already have, in one message. Find the business's number (web search if needed) and check it's the right location.
3. Place the call with call4me_place_call and the voice I picked, show me the calling_number it returns, then keep calling call4me_get_call with wait_seconds until it finishes. Answer any open question right away with call4me_answer_question; the business is waiting on the line.
4. Tell me the result in one or two lines, and keep using that voice for my calls unless I say otherwise.`;
}

/** The blog: find the post that fits a chore, then do it. */
export function blogPrompt(origin: string, key: string | null): string {
  return `Read the call4me blog (${origin}/blog, every post as markdown in ${origin}/llms.txt) and help me get a phone chore done with call4me.

${connect(origin, key)}

Ask me what I need called for. If a post covers it, use its tips. Then call call4me_get_requirements for the category, ask me in one message for anything missing, place the call with call4me_place_call, follow it with call4me_get_call until it finishes, and tell me the result in one or two lines.`;
}

/** One blog post: do what it describes, for me. */
export function postPrompt(origin: string, key: string | null, slug: string, title: string): string {
  const call = ARTICLE_CALLS[slug];
  return `Read "${title}" (${origin}/blog/${slug}, send Accept: text/markdown for the markdown) and help me with ${call ? `my own ${call.business} call` : 'my own task'} using call4me.

${connect(origin, key)}

${call && !call.chatgpt ? 'This task is not supported by the ChatGPT directory plugin. Use Claude or another assistant connected to the general call4me MCP server. Do not try to bypass the plugin category restrictions.\n\n' : ''}${call?.ask ?? 'Ask what I want done. Check whether the article establishes a suitable phone route for my situation. If it says phone support is unavailable, restricted to people I do not qualify as, or the tested number only directs callers to another support channel, explain the documented alternative instead of placing a call. Never copy the recorded caller\'s personal details or assume their outcome applies to me.'}

Before dialing, call call4me_get_requirements for the category and ask me in one message for anything it needs that you don't have. Check the current business number and hours. Place only the call I asked for with call4me_place_call, follow it with call4me_get_call until it finishes (answer open questions right away with call4me_answer_question), and tell me the result in one or two lines. If I need to join, explain first that my phone will ring and show the actual calling number.`;
}
