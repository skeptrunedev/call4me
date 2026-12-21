---
title: Can Instinct AI make phone calls? Concierge or call4me inside Instinct
seoTitle: Can Instinct AI make phone calls? Concierge vs call4me
subtitle: Instinct offers phone calls through Concierge. On accounts without a custom MCP connector, call4me works through a Vault login on call4.me with a website password. Here is the tested setup, what did not work, and a recorded Codex call.
description: Instinct calling runs through its announced Concierge feature, or call4me through a Vault login on call4.me. The tested setup, MCP limits, and a recorded Codex example.
date: 2026-10-04
updated: 2026-12-21
tags: instinct ai, instinct concierge, instinct mcp, instinct vault, call4me, ai phone assistant
authors: nick
imageAlt: Instinct Concierge and call4me inside Instinct
---

**If you already use Instinct as your personal assistant, call4me can work inside it through Instinct's browser and a Vault login.** Instinct also has its announced Concierge phone feature, and its own homepage documents no custom MCP connector. We tested the call4me connection inside Instinct over iMessage on December 21, 2026: Instinct signed in to call4.me with a Vault login, read the call4me balance on the account page, and showed the "make a call" form fields. We did not test Instinct Concierge or dial a call through Instinct in that test.

This guide covers Instinct's published calling offer, the tested call4me setup inside Instinct, why the Vault-to-MCP route people share did not work for us, and an actual recorded Codex research call.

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

| Question | Instinct Concierge | call4me for Instinct | Claude Code or Codex with call4me |
|---|---|---|---|
| Where does the request start? | In your Instinct conversation | In your Instinct conversation, using its browser on your call4me account page | In the coding agent session you use |
| What are you choosing? | Calling inside Instinct's personal assistant | call4me's caller, run through the signed-in call4me website | An MCP calling tool added to your existing agent |
| How does the agent get the result? | Not tested | The call's page shows status, outcome and transcript | MCP tools return status, transcript, open questions and outcome |
| What is demonstrated here? | The founder's announcement | Tested sign-in, balance read and call form check inside Instinct (Dec 21, 2026) | Our recorded Codex call and published setup tests |

If Instinct already holds your plans and preferences, its own Concierge feature is a natural place to start if your account has it. If you want the call to use call4me's caller, transcripts and join or listen controls, the Vault login route works without a custom connector.

call4me supplies the telephone conversation. Instinct or your coding agent chooses the questions, passes the relevant context, follows progress and evaluates the answer. This does not reproduce Instinct's wider personal assistant, memory or application integrations.

## Use call4me inside Instinct (tested December 21, 2026)

Instinct has no custom MCP connector on the account we tested. Its assistant refused prompts that asked it to connect to an MCP server or read a Vault token into a script, but it did sign in to a website with a Vault login and read the page. This is the working route:

1. Sign in to call4me with Google, X or an emailed link at [call4me's sign in page](/login). Your first sign in creates the account. There is no separate agent registration form.
2. Open [your account](/login?next=/account). Near the top, under **website password**, set a password for signing in with your call4me email. If your account already has a password, use that one. Note the call4me account email shown at the top of the page.
3. In Instinct, open the Vault at app.instinct.com (or Settings, Vault) and add a login:
   - **Name:** `call4me`
   - **Username:** your call4me account email
   - **Password:** your call4me website password (not an API key)
   - **Website:** `call4.me`
   - Choose **Agent's computer** and save. The page says "Your agent can read it on its computer."
4. Text Instinct:

> Sign in at https://call4.me/login using my Vault login named call4me (expand "sign in with a password"), then open https://call4.me/account and tell me my balance and the fields of the "make a call" form. Don't place any calls yet. If you are signed in as another account, sign out or use a fresh browser session.

5. Instinct fills the email and password from the Vault login and reads the account page. A real balance in its reply means the connection works. On our test account Instinct reported the balance and listed the form fields, then said it had not submitted anything. If it reports the wrong account, tell it the call4me email to use and have it sign out of the other session first.

To make a call after that, tell Instinct the business, number, goal and anything the caller may agree to, and ask it to use the **make a call** form on the account page. For example:

> On https://call4.me/account, use the "make a call" form to call Nopa at (415) 864-8643 and ask whether they have a table for 4 tomorrow around 7pm under Khami. Don't place the call until I confirm the details.

The call's page shows status, the outcome and the transcript. You can also open the call from the calls list on the same account page.

### Why the Vault-to-MCP route did not work for us

Several guides suggest connecting an MCP server to Instinct by saving its URL and token as a Vault login and asking Instinct in chat to connect. We tried that with call4me on the same account and it did not work:

- Instinct's assistant said the Vault is fill-only for supported websites and that it cannot read a saved secret into code, a file or an environment variable. It refused to pass the Vault key to a script for a read-only balance check.
- It also refused prompts to connect an MCP server over HTTP, to start an OAuth device login from a script, and to use a saved login whose username was `https://call4.me/mcp` as an MCP credential. It recommended a supported MCP client instead.
- The account's workspace had no Settings or MCP connections section on December 21, 2026. Some guides say some accounts show one; if yours does, add `https://call4.me/mcp` with your API key as an `Authorization: Bearer` header (or OAuth) and test `call4me_get_balance`. Do not assume it exists without checking; it was not on our account.

Do not paste your API key into an Instinct chat message. Instinct warns against sharing secrets in chat, and the Vault login above keeps the password out of the conversation. call4me also has a dedicated [call4me for Instinct](/instinct) page that accepts a call4me email and API key, but on our test account Instinct used the regular login page and the account page call form.

call4me's [authentication guide](/auth.md) describes the supported MCP connection methods for clients that have MCP. Its [REST API](/api/openapi.json) also includes call operations at `/api/calls`, numbers and recordings; the account page form uses the same account and caller.

## How call4me signup works

Connecting another agent involves three separate steps: creating your call4me account, authenticating the connection, and confirming that the agent can actually use it.

1. Open [call4me's sign in page](/login) yourself and continue with Google or X. Your first sign in creates the account. There is no separate agent registration form.
2. Open [your account](/login?next=/account). For clients that support OAuth, complete the connection's browser sign in and consent. For clients using a key, get your personal API key here. For Instinct, set a website password and use the Vault login steps above.
3. Configure the client for the remote MCP endpoint, `https://call4.me/mcp`, or for Instinct sign in at `https://call4.me/login` with the Vault login and open `https://call4.me/account`. An API key works in an `Authorization: Bearer` header on MCP. Complete browser authentication or use a credential method your client actually supports.
4. Ask the agent to check the balance without placing a call. For MCP clients, run `call4me_get_balance`. For Instinct, the balance is on the account page after it signs in. A real balance response establishes account access. A message saying the integration is ready does not.
5. Before dialing, check your calling credits and give the agent a bounded task.

Have the person complete the Google or X sign in rather than asking an agent to create an independent identity. An existing account does not mean every client is connected to it.

## Can Instinct connect to a custom MCP server?

Instinct's [homepage](https://www.instinct.com/) documents no MCP connector setting as of December 21, 2026. One community report says a Vault login with the MCP URL as its username and the token as its password can be connected by asking Instinct to "mark it as an Agent item." On the account we tested, that prompt was refused and the assistant said no supported Vault approval flow existed for MCP. If your account has an MCP connections section, try the server URL `https://call4.me/mcp` with a Bearer header or OAuth; if it does not, use the website password and account page route above.

Do not assume Instinct has the same connector interface or credential storage as [Meta Muse](/blog/meta-muse-ai-agent-phone-calls). Meta Muse can build a custom integration with the MCP SDK; Instinct's tested route is a Vault login on a website.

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

The call used our supported legacy MCP connection. Separate tests verified the current `https://call4.me/mcp` endpoint with an API key, and fresh Codex browser OAuth followed by a balance read. The linked guides distinguish those tests; this recording is not a new Instinct call. Our Instinct test on December 21, 2026 verified the Vault sign-in, balance page and form fields, not a dialed call.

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
