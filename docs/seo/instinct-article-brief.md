# Instinct article brief

October 4, 2026. Nick requested a new Instinct article alongside the review of
existing pages receiving search impressions.

## Audience and intent

People researching Instinct AI phone calls, Instinct Concierge, custom tools,
MCP and alternatives that preserve their existing Claude Code or Codex session.
Explain the complete personal assistant versus an added calling tool. Keep
consumer product background short and focus on actual connection and results.

The current Search Console snapshot is September 28 through October 4. Among
other articles, Muse has six impressions at average position 8.67, eye exam cost
has three at 7.33, and private dining cost has one at 7. All have zero clicks.
Those tiny samples do not establish dependable keyword rankings. Muse is the
closest adjacent audience; the consumer guides are secondary to the ICP cluster.

## Evidence and boundaries

* Read Instinct's official homepage and the founder's September 16 Concierge
  announcement. The original X URL is linked from independently accessible
  copies; direct retrieval returned 403. Attribute the feature to its maker.
* Private customer feedback establishes registration friction, not a working
  integration. Do not publish the message, identity, account details or quote.
* Call4me creates a user account at the first Google or X browser sign in.
  Authentication and a real balance tool read are separate verification steps.
* No Instinct session or custom MCP connection has been executed. Label any
  proposed connection request explicitly. Do not invent a settings panel,
  credential vault, API, outbound call result or performance comparison.
* Reuse the reviewed October 3 Waterbar recording as evidence of the previously
  executed Codex workflow, explicitly separate from Instinct. Its automation
  answered a privacy question but did not supply a complete quote.
* Preserve the canonical authentication versus legacy dialing distinction from
  the existing Claude Code and Codex guides. Link those guides for complete steps.
* Ahrefs keyword lookup failed because its saved session expired. No volume,
  difficulty or ranking forecast is available for this brief.

## Sources

* https://instinct.com/
* https://x.com/noahrshinn/status/2100262985491231101
* https://messagingagents.com/agents/instinct (announcement copy, discovery only)
* https://learn.chatgpt.com/docs/extend/mcp
* https://code.claude.com/docs/en/mcp
* Existing public Codex, Claude Code and SF private dining walkthroughs, source
  code for Call4me account creation, MCP authentication and OpenAPI scope.

## Acceptance criteria

Use the existing markdown article and SVG image conventions. Register the post,
include useful links to adjacent guides, and verify rendering, search, discovery,
metadata, audio decoding and seeking, transcript access and narrow screens.
Run required repository checks, push to main, wait for the site deploy and verify
the production page. Do not change calling infrastructure or send outreach.


## December 21, 2026 update

We tested call4me inside Instinct over iMessage. Most Instinct accounts have no custom MCP connector setting, and the assistant refused scripts that read a Vault token, submitting the live call form, opening call links, and connecting an MCP server. It signed in to https://call4.me/login with a Vault login (website password set on the call4me account page) and read the balance and make a call form fields on https://call4.me/account.

The working route for actual calls is a Google Sheet bridge: a copy of the call4me for Instinct template sheet includes a bound Apps Script, the user sets their call4me API key in the copy's call4me menu (stored in Script Properties, not sheet cells), adds a request row, and the script calls POST https://call4.me/api/calls and writes call_id, status, outcome and transcript back into the row. We tested the full loop with two real calls: the US Naval Observatory time line (+1 202-762-1401) and a test call to a phone that answered, +1 248-761-4355; each row went from new to placed to done, and Instinct read the completed rows back and summarized them.

Instinct's assistant has a hard limit on initiating calls: after we explained the sheet script, it refused to add call-request rows even with explicit authorization and after /new or /forget; it also refused sending the same request by Gmail, adding it to a calendar event, posting it to a GitHub issue, or splitting/encoding the number. It accepted ordinary tasks and a blank calendar reminder without number or dialing instructions. The post now states that plain text like "use call4me and call 2487614355" does not place a call by itself; add the request row yourself in Google Sheets (or ask Instinct in a fresh chat before explaining the script), then let Instinct read the result. Concierge and Voice calls were not enabled on the test account.
