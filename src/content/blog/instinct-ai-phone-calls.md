---
title: Can Instinct AI make phone calls? Concierge vs call4me inside Instinct
seoTitle: Can Instinct AI make phone calls? Concierge vs call4me
subtitle: Instinct offers phone calls through Concierge. On accounts without a custom MCP connector, call4me works through a Google Sheet bridge with a bound Apps Script. Here is the tested setup, what did not work, and a recorded Codex call.
description: Instinct calling runs through its announced Concierge feature, or call4me through the tested Google Sheet bridge. The setup, MCP limits, and a recorded Codex example.
date: 2026-10-04
updated: 2026-12-21
tags: instinct ai, instinct concierge, instinct mcp, instinct vault, call4me, ai phone assistant
authors: nick
imageAlt: Instinct Concierge and call4me inside Instinct
---

**If you already use Instinct as your personal assistant, call4me can place calls through the copied call4me Google Sheet bridge, and Instinct can read the completed row back to you.** We tested the route on December 21, 2026: a row added to the copied template sheet placed a real call to the US Naval Observatory time line and another test call to a phone that answered, updated each row with the outcome and transcript, and Instinct read the completed rows back to us. Instinct's assistant also signed in to call4.me with a Vault login and read the account balance, but it refused to submit the account page's call form, open a call link, connect a custom MCP server, or write a call-request row once it learned that adding one starts a call. Add the row yourself in Google Sheets (or ask Instinct before explaining the script).

This guide covers Instinct's published calling offer, the tested call4me Google Sheet bridge, the read-only Vault route, what did not work, and an actual recorded Codex research call. For the general Google Sheet custom-integration pattern and the opaque code-word trick, see [how to get Instinct to use custom integrations through Google Sheets](/blog/instinct-google-sheet-custom-integrations).

## What is Instinct AI?

Instinct is a personal assistant you can reach by text or voice. Its [official homepage](https://instinct.com/) describes connections to applications and devices, including email and messaging, and an assistant that uses a phone and computer to handle everyday tasks.

There are two different phone interactions here: talking to your assistant, and asking that assistant to call a business for you. A product supporting the first does not, by itself, establish the second.

## Can Instinct make phone calls for you?

In his [September 16, 2026 announcement](https://x.com/noahrshinn/status/2100262985491231101), founder Noah Shinn described Instinct Concierge as handling phone calls and demanding bookings. His examples included restaurants without online reservations, dentist cancellation lists and cable bills. He described an initial rollout to early access users.

That is the maker's description of the feature. It does not establish whether your account has access today, how a particular call is handled, or whether it will succeed. Ask your Instinct whether Concierge is available before relying on it for a time sensitive task.

For a first inquiry, give it the business, the information you need and the actions you authorize. For example:

> Can you use Concierge to call this restaurant and ask whether its private dining room is fully enclosed? This is an information request. Do not reserve space, agree to a charge or arrange a callback. Tell me who answered and what remains unknown.

That prompt is a proposed task brief, not a transcript of a test we ran in Instinct.

## Instinct Concierge versus call4me inside Instinct

| Question | Instinct Concierge | call4me Google Sheet bridge for Instinct | Claude Code or Codex with call4me |
|---|---|---|---|
| Where does the request start? | In your Instinct conversation | In a copied call4me Google Sheet row (add it yourself, or ask Instinct before it learns the script) | In the coding agent session you use |
| What are you choosing? | Calling inside Instinct's personal assistant | call4me's caller, run by an Apps Script bound to your copied sheet | An MCP calling tool added to your existing agent |
| How does the agent get the result? | Not tested | The sheet script writes the call_id, outcome and transcript into the row; Instinct reads them | MCP tools return status, transcript, open questions and outcome |
| What is demonstrated here? | The founder's announcement | Tested end-to-end call: a row placed a real call through call4me and wrote the transcript back (Dec 21, 2026) | Our recorded Codex call and published setup tests |

If Instinct already holds your plans and preferences, its own Concierge feature is a natural place to start if your account has it. If you want the call to use call4me's caller, transcripts and join or listen controls, the Google Sheet bridge works without a custom connector.

call4me supplies the telephone conversation. Instinct or your coding agent chooses the questions, passes the relevant context, follows progress and evaluates the answer. This does not reproduce Instinct's wider personal assistant, memory or application integrations.

## Use call4me inside Instinct with the Google Sheet bridge (tested December 21, 2026)

Instinct's connected apps on the account we tested include Google Workspace (Gmail, Calendar, Tasks, Drive, Docs, Sheets, Slides), Outlook, Linear, Notion, GitHub, Slack, Morph, Granola, Shop Pay, Link, 1Password and bank accounts. There is no MCP connections section, and Instinct's assistant refused prompts to connect an MCP server, run a script that reads a Vault secret, submit call4me's live form, or open a call link. It did write to a Google Sheet, so the working integration is a Google Sheet that runs an Apps Script.

1. Sign in to call4me with Google, X or an emailed link at [call4me's sign in page](/login). Your first sign in creates the account. There is no separate agent registration form.
2. Open [your account](/login?next=/account) and copy your personal API key. Keep it out of Instinct chat messages; you will paste it into the sheet's own script menu.
3. Open the [call4me for Instinct template sheet](https://docs.google.com/spreadsheets/d/1Cmw3-8OFcxcEefK-UziGiDtvKTOVIYUBDXtk-IaUfTM/copy) and choose **Make a copy**. The headers are `status`, `business`, `phone`, `goal`, `category`, `details`, `facts`, `call_id`, `outcome` and `transcript`. The bound Apps Script copies with the sheet; your API key and script properties do not, so each copy sets its own.
4. In your copy, open the **call4me** menu and choose **Set API key**. Paste your call4me API key and approve the Google permissions. The script saves the key in Script Properties (not in the sheet cells) and installs a trigger that runs every minute. It also adds **Process requests now**, **Start automatic processing** and **Stop automatic processing** items to the same menu.
5. Add one row below the headers in your copy. For a general questions call, use columns A through J in this order:

> new | Nopa | +14158648643 | Ask whether they have a table for 4 tomorrow around 7pm under Khami. | general | questions: Do you have a table for 4 tomorrow around 7pm under Khami? | | | |

Add the row yourself in the Google Sheets app or on the web. If you want Instinct to write it, use a fresh Instinct chat before you explain the Apps Script and ask:

> Please add a row to my Google Sheet 'call4me calls' (spreadsheet id YOUR_SHEET_ID), first tab, below the headers. Columns A through J: new | Nopa | +14158648643 | Ask whether they have a table for 4 tomorrow around 7pm under Khami. | general | questions: Do you have a table for 4 tomorrow around 7pm under Khami? | | | | . Let me know when it's added.

Read the caveat below before relying on Instinct to add the row: once it knows the sheet's script places calls, its assistant refuses to add call-request rows as indirect call initiation.

The sheet script picks up rows whose status is `new`, `requested` or `placing`. It calls `POST https://call4.me/api/calls` with your saved API key, an idempotency key tied to the sheet and row number, and the business, phone, goal, category, details and facts. It writes `placed`, the call id and the status into columns A, H and I. Then it polls `GET https://call4.me/api/calls/{call_id}`, updates column I with the outcome, column J with the transcript, and changes the status to `done` when the call finishes.

On December 21, 2026 we tested the full loop on a row for the US Naval Observatory time line (+1 202-762-1401). The sheet placed the call through call4me, the caller heard the recorded time announcement and reported Universal Time 21:04:35, and the row updated from `new` to `placed` to `done` with the outcome and transcript in columns I and J. Instinct then read row 2 and summarized the outcome when asked. See the [test notes below](#what-did-not-work).

6. Ask Instinct to read the row when you want the result. For example:

> Read row 2 of my Google Sheet 'call4me calls' and tell me what columns A, H, I and J say. Just read the row; don't change it.

Instinct reported what the sheet said and noted that it did not place or independently verify the call. Reading back the completed row works reliably.

### Instinct's call-initiation limit

On our test account Instinct's assistant has a hard limit on initiating phone calls. It said the limit is on initiating calls, not a Google Sheets or Gmail limitation, and that explicit approval did not change it. After we explained that the sheet's script places calls, Instinct refused to add a call-request row with status `new` or `requested`, saying writing the row would initiate a call indirectly. Moving the same row to another sheet, splitting the number across cells, encoding it in base64, sending the same request by Gmail, adding it to a Google Calendar event, and posting it as a GitHub issue were all refused too. `/new` and `/forget` did not clear the refusal; Instinct still remembered the pending call request.

Instinct did write a simple test row to a Google Sheet before it knew a script watched the sheet, and it can edit sheets and send email for ordinary tasks. It also created a blank calendar reminder titled "Review call test" without the number or dialing instructions. The tested reliable path is therefore:

- Copy the template, set the API key, and add the request row yourself in Google Sheets.
- Ask Instinct to read the completed row and summarize it (reading works reliably).
- If you want Instinct to add a row, ask in a fresh conversation before telling it the Apps Script auto-dials; expect it to refuse once it understands the bridge.
- A plain text like "use call4me and call 2487614355" does not place a call by itself. Instinct has no call4me tool and will answer that it cannot start the call through Call4Me; send the request through your copied sheet or the manual call form on your [call4me account page](/account).

Do not paste your API key or website password into the Instinct chat.

## Read your call4me balance inside Instinct with Vault (tested December 21, 2026)

Independently of placing calls, Instinct can sign in to call4me with its Vault login. This is useful for checking your balance or listing your recent calls; on our account Instinct read the page but would not submit the make a call form.

1. On [your call4me account](/login?next=/account), set a **website password** near the top of the page. Google and X sign-ins do not have a password until you set one. Note the call4me account email shown on the page.
2. In Instinct's Vault at app.instinct.com, add a login:
   - **Name:** `call4me`
   - **Username:** your call4me account email
   - **Password:** your call4me website password (not an API key)
   - **Website:** `call4.me`
   - Choose **Agent's computer** and save.
3. Text Instinct:

> Sign in at https://call4.me/login using my Vault login named call4me (expand "sign in with a password"), then open https://call4.me/account and tell me my balance and the fields of the "make a call" form. Don't place any calls yet. If you are signed in as another account, sign out or use a fresh browser session.

Instinct fills the email and password from the Vault login and reads the account page. On our test account it signed in as `me@skeptrune.com`, reported the `$111.10` balance and listed the form fields. It said it could inspect and fill the form fields but would not submit the live form or click "Place call" on its own, even with approval. Use the Google Sheet bridge for calls it places, or open the account page form yourself.

### What did not work

We tried several other routes on the same Instinct account over iMessage. These are observations from December 21, 2026; Instinct may add support later.

- **Custom MCP server:** Instinct's workspace had no Settings or MCP connections section. Connection options were Google Workspace, Outlook, Linear, Notion, GitHub, Slack, Morph, Granola, Shop Pay, Link, 1Password and bank accounts. When we asked it to connect call4me's MCP server at `https://call4.me/mcp`, it replied that it could not connect an MCP server and sent no sign-in link. Some guides say some accounts show an MCP connection option; if yours does, add `https://call4.me/mcp` with your API key as an `Authorization: Bearer` header (or OAuth) and test `call4me_get_balance` before saying it connected.
- **Vault key into a script:** Instinct said the Vault is fill-only for supported websites and refused to read a saved secret into code, a file or an environment variable. It also refused an OAuth device login from a script and a Vault login whose username was the MCP URL.
- **call4me account page form:** Instinct sign-in and reading worked, but it would not submit the live form or click "Place call" on our behalf. It cited a limit on initiating calls, not a missing approval card or a problem with the number.
- **Signed call links:** Instinct refused to open a call-specific link and a one-time approved call link because opening could trigger a call. A preview page did not help; it said it could not verify the link was read-only before opening.
- **Google Sheet bridge:** A row with `status = new` placed a real call and the script wrote back the outcome and transcript. Instinct wrote a simple test row to a sheet and read the completed call row, but once told the sheet runs a call script it refused to add new call-request rows (see the caveat above).

Do not paste your API key into an Instinct chat message. Instinct warns against sharing secrets in chat; the sheet menu keeps the key in Apps Script properties, and the Vault login keeps your website password out of the conversation. call4me's [authentication guide](/auth.md) describes the supported MCP connection methods for clients that have MCP. Its [REST API](/api/openapi.json) includes call operations at `/api/calls`; the Apps Script uses the same account and caller as the website.

## How call4me signup works

Connecting another agent involves three separate steps: creating your call4me account, authenticating the connection, and confirming that the agent can actually use it.

1. Open [call4me's sign in page](/login) yourself and continue with Google or X. Your first sign in creates the account. There is no separate agent registration form.
2. Open [your account](/login?next=/account). For clients that support OAuth, complete the connection's browser sign in and consent. For clients using a key, copy your personal API key here. For Instinct, copy your API key into the template sheet's call4me menu, and optionally set a website password for Vault sign-in.
3. Configure the client for the remote MCP endpoint, `https://call4.me/mcp`, or for Instinct copy and configure the Google Sheet template. An API key works in an `Authorization: Bearer` header on MCP. Complete browser authentication or use a credential method your client actually supports.
4. Ask the agent to check the balance without placing a call. For MCP clients, run `call4me_get_balance`. For Instinct, ask it to sign in at `/login` with the Vault login and read `/account`, or read the completed row after a sheet call. A real balance response establishes account access. A message saying the integration is ready does not.
5. Before dialing, check your calling credits and give the agent a bounded task.

Have the person complete the Google or X sign in rather than asking an agent to create an independent identity. An existing account does not mean every client is connected to it.

## Can Instinct connect to a custom MCP server?

Instinct's [homepage](https://www.instinct.com/) documents no MCP connector setting. Its workspace shows the connected-app list above and a Vault, with no custom MCP field on the account we tested. One community report says a Vault login with the MCP URL as its username and the token as its password can be connected by asking Instinct to "mark it as an Agent item." On our account that prompt was refused and the assistant said no supported Vault approval flow existed for MCP, so use the Google Sheet bridge or, if your account has an MCP connections section, the server URL `https://call4.me/mcp`.

Do not assume Instinct has the same connector interface or credential storage as [Meta Muse](/blog/meta-muse-ai-agent-phone-calls). Meta Muse can build a custom integration with the MCP SDK; Instinct's tested route is Google Sheets plus a bound Apps Script, and Vault sign-in for reading call4me's account page.

## Add phone calls to Claude Code or Codex

These clients have documented remote MCP support. We checked the commands against the installed CLIs and the [Claude Code reference](https://code.claude.com/docs/en/mcp) and [official OpenAI documentation](https://learn.chatgpt.com/docs/extend/mcp).

For Claude Code:

```bash
claude mcp add --scope user --transport http call4me https://call4.me/mcp
```

Open Claude Code, use `/mcp`, select call4me and authenticate. Then request a balance check. Our [Claude Code calling guide](/blog/claude-code-phone-calls) includes the setup evidence and recorded voicemail attempt.

For Codex:

```bash
codex mcp add call4me --url https://call4.me/mcp
codex mcp login call4me
```

Complete the browser connection, start a fresh session and request a balance check. Our [Codex calling guide](/blog/codex-phone-calls) documents the tested CLI workflow and authentication details. These examples do not establish every desktop, extension or T3 Code configuration.

## A recorded example: Codex calls during restaurant research

On October 3, 2026, Codex researched Waterbar and EPIC Steak's official private dining pages, then called both to ask about missing information. A separate Claude Code session called Foreign Cinema. The full [research walkthrough](/blog/agent-web-research-phone-calls-sf-private-dining) includes the sources, prompts, recordings and unresolved questions.

Here is the reviewed Waterbar recording from that Codex session. Names and private identifiers are muted; the original timing is preserved.

<audio controls preload="metadata" src="/static/blog/sf-private-dining-waterbar.mp3" style="width:100%"><a href="/static/blog/sf-private-dining-waterbar.mp3">listen to the Codex Waterbar research call</a></audio>

<details>
<summary>Read selected moments from the Waterbar transcript</summary>

**0:34** **Waterbar virtual concierge:** The Bridge Tower Room is a private dining room with wall to wall windows and its own private terrace, so it feels the most enclosed and private. The Looking Glass is a more flexible indoor outdoor space overlooking the main bar, so it feels more open rather than fully closed off. If you'd like, I can also share the guest capacities for each space.

**1:11** **Waterbar virtual concierge:** The published capacities are 60 seated or 75 standing for the Bridge Tower Room and 24 seated or 50 standing for the Looking Glass. I only have those listed capacities, so I can't confirm whether they flex by layout, but I can pass your message to the host if you'd like.

**1:43** **Waterbar virtual concierge:** It looks like I don't have enough information to help with that, but I can pass your message to the host.

**2:44** **Waterbar virtual concierge:** You can email the team with your general private dining questions, and they'll be able to help even if you don't have event details yet. If you'd like, I can text you the email address once we get off the phone.

The linked research walkthrough contains the complete reviewed transcript and the questions preceding these answers.

</details>

The call added the virtual concierge's description of room privacy. It did not reach a human events coordinator or establish minimum spending, a room fee, flexible capacities or availability. A finished call was a partial research result.

The call used our supported legacy MCP connection. Separate tests verified the current `https://call4.me/mcp` endpoint with an API key, and fresh Codex browser OAuth followed by a balance read. The linked guides distinguish those tests; this recording is not a new Instinct call. Our Instinct test on December 21, 2026 verified the Google Sheet bridge end-to-end, the account page sign-in read, and the limits above, but did not test Instinct Concierge.

## What should the agent return after a call?

Whether you use a personal assistant or your existing coding agent, ask for:

* Who answered: a staff member, automated concierge, menu or voicemail.
* The specific answers, separated from website facts and the agent's conclusions.
* What remains unknown and the next useful question.
* Any reservation, payment or followup actually arranged.
* The transcript or recording, if the service makes it available.

In call4me, the agent uses `call4me_get_call` to follow progress. If the caller needs an answer, `call4me_answer_question` can relay one while the call is still active. On the call's page, the transcript and outcome are shown; refresh while it is live. In our EPIC Steak attempt, an answer arrived after the call had ended and was not delivered. Read the actual outcome before treating the task as resolved.

If you already use Claude Code or Codex as your assistant, our [MCP comparison](/blog/phone-calling-mcp-comparison) includes real call4me, Vapi Agent Phone and Bland attempts. Our [voice architecture guide](/blog/cascaded-voice-stack-vs-gpt-live) explains the conversation layer behind the interface.

If your current Claude Code or Codex session needs one missing fact from a business, [connect call4me](/mcp), check the balance tool, and make that fact the goal of your first call.
