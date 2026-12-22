# call4me

call4me makes real phone calls to businesses for you from Claude, one call at a time after you approve it. Tell Claude what you need, like a table for four on Saturday, a vet appointment next week, a quote from a plumber, or whether a store has something in stock. call4me dials the business, opens by saying an AI assistant is calling for you and that the call is recorded (and asks if that is okay), gets through phone menus and holds, talks to whoever answers, and reports back with the outcome and a transcript.

**AI caller and recording disclosure:** Every call placed through the Claude connector (`https://call4.me/claude/mcp`) opens by saying an AI assistant is calling for the user and that the call is recorded, and asks if that is okay. If the person would rather not talk to an AI or be recorded, the caller thanks them and hangs up. Calls are recorded and transcribed by call4me's phone carrier (Telnyx). With zero data retention enabled in the account (1.5x the call price), call4me deletes the call's brief, transcript, outcome, and recording an hour after it ends and does not record calls it answers.

## What's in the plugin

- **call4me connector**: the remote MCP server at `https://call4.me/claude/mcp` (Streamable HTTP, OAuth 2.1). You sign in with your call4me account (Google or X) the first time Claude uses it.
- **call4me skill**: guides Claude through asking for your approval for each call, collecting what the call needs, placing one call at a time, answering mid-call questions, steering a live call, joining or listening in, scheduling or cancelling one approved call, saving profile details only with your agreement, and summarizing the result.

## Use it

Add it from the Claude directory, or in Claude Code run:

```
/plugin install call4me --marketplace skeptrunedev/call4me
```

Then connect the call4me connector (in Claude Code, `/mcp`, pick call4me, and sign in) and ask Claude:

- "Call Nopa in San Francisco and book a table for 4 this Saturday around 7pm."
- "Call the hardware store near me and ask if they have a 20 amp GFCI outlet in stock."
- "Find a plumber nearby and call to get a quote for fixing a leaking kitchen faucet."

Claude collects the details the call needs and should confirm with you before calling `call4me_place_call`. The tool places one call at a time when Claude calls it; it never runs bulk calls, parallel calls, lists, campaigns, or recurring calls. You can join a call from your own phone, listen in silently and press 1 to join, schedule one approved call for later, or cancel a scheduled call before it dials.

## What it can do

- **Calls**: places real outbound phone calls to businesses, or people who expect the call, one at a time and only after you explicitly ask for and approve that specific call. Gets through phone menus, waits on hold, asks questions (hours, prices, availability, quotes), books, changes, or cancels appointments and reservations, and leaves messages.
- **Live controls**: follows call status, open questions, live transcripts, and the final outcome; sends mid-call answers to the caller's questions; steers a live call with new instructions; rings your phone to join; lets you listen in silently; and ends a call early.
- **Scheduling**: schedules ONE user-approved call for later, cancels it before it dials, and lists scheduled and recent calls. Never creates recurring or bulk schedules.
- **Account**: reads your saved profile, prepaid balance, phone numbers, usage, and requirements; saves, updates, or removes saved profile fields with your agreement (the `call4me_save_profile` tool writes the supplied fields, and an empty string removes a field).
- **Recordings**: fetches temporary download links for recordings of finished calls.
- **Callbacks**: when a business calls back your call4me number within 14 days about an unfinished call, call4me answers as an AI assistant, tells the person it is an AI, and tries to finish the task within the facts you approved, or takes a message.

## Data, writes, and billing

The plugin runs no local code. Claude sends call details (the business's number, goal, facts/details you approve, and any answers or steering instructions) to call4me at call4.me. The connector reads your call4me profile, balance, numbers, usage, call history, transcripts, outcomes, and recording links. Writes and sends: places calls, schedules or cancels calls, sends mid-call answers and steering instructions, rings your phone to join or listen, ends calls, saves/updates/removes saved profile fields, and requests recording download links.

Call4me stores the call request, business, goal, transcript, outcome, and recording in your account unless zero data retention is enabled (which deletes the brief, transcript, outcome, and Telnyx recording an hour after the call ends). Saved profile fields remain until you remove them or delete your account. You can see, edit, and delete saved fields on your call4me account page.

Calls spend **prepaid credits** from your call4me account: $0.25/min from pickup (including phone menus; hold time is half price), unanswered/busy/failed calls are free, and credits start at $10 with no subscription required. Placing a call holds credits for `max_minutes` up front and settles to actual billed time when it ends. Credits can be added only on the call4me website, never in chat; the connector does not sell credits or buy numbers. Optional monthly reload and auto top-up, if enabled on the website, add credits when the balance runs low.

## Rules

call4me only calls businesses and services you want to reach, or people who expect the call (never people who aren't expecting it, emergency services, or premium-rate numbers). No telemarketing, surveys, debt collection, political calls, or bulk/recurring campaigns. The caller calls for you, opens by saying an AI assistant is calling for you and that the call is recorded, and never claims to be you. A call can fail or end without the result you wanted, so check anything important.

- Website: https://call4.me
- Support: https://call4.me/support
- Privacy: https://call4.me/privacy
- Terms: https://call4.me/terms
- Rules: https://call4.me/rules
