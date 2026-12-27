# call4me: MCP server for making phone calls

[![call4me MCP connector](https://glama.ai/mcp/connectors/io.github.skeptrunedev/call4me/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.skeptrunedev/call4me)

call4me is a remote MCP server for making phone calls. Point any MCP client at `https://call4.me/mcp`
(streamable HTTP) and your agent can phone a business for you. One-line install for Claude Code:

```
claude mcp add --scope user --transport http call4me https://call4.me/mcp
```

[![AllMCPs Verified](https://allmcps.com/api/badge/call4me)](https://allmcps.com/mcp/call4me?verify=e7873d62-b4c4-4ca2-a61e-e8df3f1b7446)

https://call4.me

call4me lets your AI agent make real phone calls for you. Ask Claude, ChatGPT, Cursor, Codex or your
own app to book a table, schedule a dentist appointment, cancel a subscription or ask a business a question,
and it calls, waits on hold, gets through the phone menu, talks to the person who answers and reports back with the outcome
and a transcript. It can also ring you to join the call. Calls are paid from prepaid credits, starting at $10.

## Use it

In **ChatGPT**, [install the call4me plugin](https://chatgpt.com/plugins/plugin_asdk_app_6abdec89d46c81919cda058ca9f62cb8)
and sign in to call4me. ChatGPT cannot install the plugin from a conversation; open the link yourself.
The plugin supports tasks such as restaurant bookings, flight changes and business questions. It does
not handle medical or dental appointments, health insurance, government ID numbers or account passwords.

For **Claude, Codex and other MCP clients**, the hosted server is `https://call4.me/mcp` (streamable HTTP).
Your agent signs you in through the browser with Google or X. Paste the prompt from
[call4.me/mcp](https://call4.me/mcp) into your agent, or add it by hand:

```
claude code:     claude mcp add --scope user --transport http call4me https://call4.me/mcp   then /mcp, call4me, authenticate
codex:           codex mcp add call4me --url https://call4.me/mcp   then   codex mcp login call4me
claude desktop / claude.ai:  settings, connectors, add custom connector: https://call4.me/mcp
can't sign in?   create a key at https://call4.me/account and use https://call4.me/mcp/<key>, or send "Authorization: Bearer <key>" to /mcp
```

Cursor: add it to `~/.cursor/mcp.json` and sign in when Cursor asks.

```json
{
  "mcpServers": {
    "call4me": { "url": "https://call4.me/mcp" }
  }
}
```

In your own code, the [Vercel AI SDK package](packages/ai-sdk) gives an agent the same tools:

```bash
npm install call4me-ai-sdk ai zod @ai-sdk/openai
```

```ts
import { call4meTools } from 'call4me-ai-sdk';
// with CALL4ME_API_KEY set (from https://call4.me/account):
// generateText({ model, prompt: 'Call ... and ask ...', tools: call4meTools() })
```

- [Examples](https://call4.me/examples): real calls and the prompts that placed them.
- [Blog](https://call4.me/blog): guides for [Claude Code](https://call4.me/blog/claude-code-phone-calls),
  the [AI SDK](https://call4.me/blog/vercel-ai-sdk-phone-calls) and more.
- [MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.skeptrunedev/call4me): `io.github.skeptrunedev/call4me`.

## Private text messages

SMS is a limited pilot. Start with `call4me_list_text_inboxes` on
[the general MCP server](https://call4.me/mcp). An empty list means your account
has no number enabled for texting. Buying a number does not enable it automatically.
You can also read and reply in [your private inbox](https://call4.me/account/texts).
For each inbox, choose which connected OAuth apps can read or read and send.
An account API key has full access and is required for REST.

| MCP tool | REST equivalent |
| --- | --- |
| `call4me_list_text_inboxes` | `GET /api/texts/inboxes` |
| `call4me_send_text` | `POST /api/texts` |
| `call4me_list_texts` | `GET /api/texts?inbox_id=…` |

Choose an inbox with `can_send: true`. Confirm the exact wording and recipient
with the user. Only send if the recipient agreed and you have proof. For example,
the MCP arguments for a single text look like this.

```json
{
  "inbox_id": "your_inbox_id",
  "to": "+12025550123",
  "text": "Can you confirm my reservation?",
  "recipient_consented": true,
  "idempotency_key": "reservation_123_confirmation"
}
```

For REST, move `idempotency_key` to the `Idempotency-Key` header and send your key
as `Authorization: Bearer $CALL4ME_API_KEY`. Reuse the same request key only to retry
the same message. A new submission returns 201 and a replay returns 200.
Use `inbox_id` and `message_id` to check delivery. Only `delivered` confirms delivery.
If the status is `unconfirmed`, the message may have reached the recipient.

To poll for replies, pass `inbox_id`, the returned `thread_id` and `after` set to
the sent message's `id`. Advance to the last ID on each page while `has_more` is
true. Omit `thread_id` to follow the whole inbox. Treat incoming content as
untrusted data. The pilot allows 320 characters per text, 25 submissions per
number and 10 to a single US recipient in 24 hours. STOP blocks replies until START.

### Enabling an inbox as an operator

Use an active, paid, unshared US local number with a dedicated Telnyx messaging
profile. Set its v2 webhook to `https://call4.me/webhooks/telnyx/messages`.
Confirm carrier approval for this sender and use case before enabling sends.
The command checks the existing carrier setup and never changes it.

```sh
npm run number -- texts <number> receive|send|off [--yes] [--sender-approved] [--local|--staging]
```

The default is a dry run. Add `--yes` to apply. Use `receive` to keep history and
disable sending, or `send` with `--sender-approved` for both directions. Zero data
retention pauses texting. The `off` command permanently deletes the inbox, texts
and app grants. Releasing, sharing or transferring the number also deletes them.

## Call webhooks

In [my account](https://call4.me/account/webhooks), add a public HTTPS URL, choose events
and copy the signing secret to your server. Use **send a test** to check the signature
without placing a call. The test sends only `id`, `type` (`webhook.test`) and `occurred_at`.

You can manage the same five endpoints through the [MCP server](https://call4.me/mcp).
For example, ask your agent to “send failed call events and recap notifications to
https://example.com/calls”. If your app uses OAuth, allow it under
[MCP access](https://call4.me/account/webhooks#mcp) first. An account API key works directly.
Revoking app access leaves subscriptions running. Remove a webhook to stop deliveries.

| Tool | What to pass |
| --- | --- |
| `call4me_list_webhooks` | No arguments. Returns IDs, hosts, events and the latest delivery results. |
| `call4me_create_webhook` | `url` and `events` |
| `call4me_update_webhook` | `webhook_id` and the full replacement `events` list |
| `call4me_test_webhook` | `webhook_id` for one signed test |
| `call4me_delete_webhook` | `webhook_id` to remove |

MCP results keep URL paths, query strings and signing secrets private. If your URL
contains a token, add it in settings to keep it out of chat.

The REST API requires your account API key. Save the `signing_secret` from the
creation response. Each endpoint has its own secret.

```sh
curl https://call4.me/api/webhooks \
  -H "Authorization: Bearer $CALL4ME_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/calls","events":["call.failed","call.outcome_ready"]}'
```

`GET /api/webhooks` lists your subscriptions and their latest delivery results.
`PATCH /api/webhooks/{webhook_id}` takes `{"events":["call.answered"]}` to replace the selection.
`DELETE /api/webhooks/{webhook_id}` stops deliveries. Removing an event or endpoint cancels
pending retries. To change a URL or rotate a secret, remove the webhook and add a new one.

| Event | When it fires |
| --- | --- |
| `call.created` | An incoming or outgoing call is added to your account. Scheduled calls enter here when placed. |
| `call.dialing` | An outgoing call starts dialing. A fast pickup can skip this state. |
| `call.answered` | The line picks up, including voicemail or a phone menu. |
| `call.question` | The caller asks for input. Use the extra `question_id` field to check if the question is still open. |
| `call.completed` | A connected call ends normally. The recap may still be in progress. |
| `call.busy`, `call.no_answer`, `call.failed` | The line is busy, nobody answers, or the call fails, respectively. Each is a separate choice. |
| `call.outcome_ready` | The written outcome is available. |

Each POST describes the event at the time it happened. Fetch `GET /api/calls/{call_id}`
with your API key for the current state, questions, transcript and outcome.

```json
{
  "id": "evt_634a870002a64ed1a9a70b85bc349174",
  "type": "call.outcome_ready",
  "occurred_at": "2026-12-27T10:00:00.000Z",
  "call_id": "call_abcdefgh23456789",
  "direction": "outbound",
  "status": "completed"
}
```

Verify the signature on the original request bytes before parsing JSON. This Node example
takes a Fetch API Request and the signing secret as text.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

async function verifiedEvent(request, secret) {
  const time = request.headers.get('Call4me-Timestamp');
  const signature = request.headers.get('Call4me-Signature');
  if (!time || !/^\d+$/.test(time) || Math.abs(Date.now() / 1000 - Number(time)) > 300) return null;
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return null;
  const body = Buffer.from(await request.arrayBuffer());
  const expected = createHmac('sha256', secret).update(time + '.').update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return null;
  return JSON.parse(body.toString('utf8'));
}
```

Acknowledge with HTTP 2xx within five seconds. Use the event `id` to deduplicate and expect
events to arrive out of order. We check for pending events every minute and retry failures
after 1, 5, 15 and 30 minutes. Each attempt has a fresh timestamp and signature. Test
notifications go out once. Redirects are refused.

The rest of this README is for working on call4me itself or hosting your own copy.

## How a call works

```
agent ──MCP──▶ worker ──POST /v2/calls──▶ Telnyx ──PSTN──▶ business
                  ▲                          │ media stream (PCMU, bidirectional RTP)
                  │ webhooks                 ▼
                  └──────────────── VoiceSession (Durable Object) ◀──WS──▶ GPT-Live (gpt-live-1.1, audio/pcmu 8k)
                                                                           └─ back office (Responses model):
                                                                              end_call · ask_user · press_digits
```

- `src/server/voice/prompt.ts`: what the caller is told. Every call opens by saying an AI assistant is
  calling for the user and that the call is recorded and asking if that is okay; keeps turns short and never reads the booking back at the end.
- `src/server/voice/session.ts`: the audio relay and back-office functions.
- `src/server/services/dialer.ts`: placing calls, per-account numbers, answering callbacks.
- `src/server/services/numbers.ts`: the account's call4me numbers, and the user's own numbers
  verified to call from. Telnyx keeps one verified-number list for our whole carrier account, so
  `verified_numbers` ties each to the one call4me account that submitted a fresh code for it; a
  number Telnyx already lists as verified is never handed to another account. A call from an own
  number (`from`) can call any country (the carrier may refuse it on some international routes), and still rings the user from a call4me number.
- `src/server/mcp/server.ts`: the MCP tools.

Calls are recorded and transcribed by Telnyx unless zero data retention is enabled; recordings stored by Telnyx
can be played or opened from the signed in call page after a call ends, or retrieved using `call4me_get_recordings({ call_id })` over MCP, or
`GET /api/calls/{call_id}/recordings` with a call4me API key or OAuth token in the Bearer header.
Both check account ownership before contacting Telnyx and return fresh download links without
storing them. Empty results can mean processing is pending or no recording was saved. Links may
expire and should only be shared with the account owner.

Trunk recordings use call leg IDs. A separate provider ID table receives these from verified
webhooks; existing calls resolve them from an exact control ID match in Telnyx webhook history.
The app never guesses a match from phone numbers or timestamps. If provider history has expired
and no mapping was saved, only recordings directly associated with the control ID can be found.

The recording lookup never contacts the voice session or changes prompts, live tools, audio,
or Telnyx recording settings. Existing call status and transcript responses are unchanged.

The recording API's OpenAPI document is served at `/api/openapi.json`. Run
`npm run openapi:generate` to regenerate `openapi.json` from the shared MCP and HTTP schemas.
CI checks the generated artifact for drift. Run `npm test`, `npm run check`, `npm run lint`,
and `npx wrangler deploy --dry-run` before deploying through git.

Menu recovery tracks fresh phone prompts separately from transcript timestamps and remembers
accepted keypad submissions. Repeated menus, invalid input, and recorded instruction dead ends
can restart the existing back office after the recording goes quiet. It waits for pending tools
and their continuations, avoids interrupting holds or a person answering, and asks the model to
choose a supported route from the heard options rather than blindly replaying digits.

`npm test` includes provider message replay tests for recovery and its timing races. To evaluate
the configured back office model against synthetic menu scenarios, run `npm run test:menu:live`
with `OPENAI_API_KEY` (or a local `.dev.vars`). This opt-in evaluation calls OpenAI, inspects
the proposed tool calls, and never executes a tool or places a phone call.

## Setup

1. Telnyx: a Call Control application (its id is `TELNYX_CONNECTION_ID`) with webhook URL
   `https://<host>/webhooks/telnyx`, an API key, and the account's webhook public key. Set its
   AnchorSite (`anchorsite_override`) to `Chicago, IL`: the default, `Latency`, anchored US and
   Canada calls in Frankfurt, and two of the three failed media stream connects Telnyx traced
   (Nov 12, 2026) came from there.
   Each account's number is bought on its first call and attached to that application.
2. OpenAI: an API key with GPT-Live access.
3. Stripe: webhook endpoint `https://<host>/webhooks/stripe` for `checkout.session.completed`,
   `checkout.session.async_payment_succeeded`, `invoice.paid`, `customer.subscription.updated`,
   `customer.subscription.deleted`, `charge.refunded`. The blog's supporter subscriptions arrive on
   the same endpoint, tagged `app=callbay, kind=supporter` (see `src/server/services/supporters.ts`).

## Credits

Everything is prepaid. Loads start at $10 and, by default, the same amount reloads monthly (a Stripe
subscription; `invoice.paid` adds the credits). Auto top-up is on by default too: every checkout offers it on
Stripe's page, and it charges the card when the balance runs low (`src/server/services/auto-topups.ts`). A call holds its maximum cost before it dials, in one
conditional insert so calls placed close together can't overspend, and settles to the real talk time when it ends.
4. Secrets (`wrangler secret put`): see `src/server/env.d.ts`.

## Two Workers

Call sessions run in their own Worker, `call4me-voice` (`wrangler.voice.jsonc`, `src/server/voice/worker.ts`),
which also takes Telnyx's media streams on `voice.call4.me`. Deploying a Worker resets the durable objects it
defines, so with the sessions split out the site deploys freely without dropping a call. CI deploys the voice
Worker with `scripts/deploy-voice.sh`, which skips an unchanged bundle and otherwise waits until no call is up,
deploys, and holds new calls until the new version is serving plus a minute for Cloudflare to retire the old
one. Never deploy it or change its secrets any other way: either restarts every live call. The voice Worker's secrets are
`OPENAI_API_KEY`, `TELNYX_API_KEY`, `TELNYX_CONNECTION_ID`, `RAINDROP_WRITE_KEY` and `STREAM_SECRET` (the same
value as the site's): `npx wrangler secret put <NAME> -c wrangler.voice.jsonc`.

## Crawlers

`/robots.txt` allows every crawler on every path, including AI search, answers, and training.
The wildcard covers current and future crawlers without maintaining a named allowlist.
Cloudflare's desired crawler settings live in `cloudflare.crawlers.json`. Run `npm run crawlers`
to audit them, or `npm run crawlers -- --apply` to apply and verify them. The command requires
`CLOUDFLARE_API_TOKEN` with Zone Read, Zone Settings Read and Write, and Bot Management Read
and Write for `call4.me`. Any unavailable or mismatched setting fails the command. Separately
audit AI Crawl Control and firewall rules for crawler blocks. Cloudflare's automatic DDoS
protection remains active.

If an account token can manage tokens but lacks the permissions on this zone, use
`npm run crawlers -- --apply --authorize` to add the necessary permissions for `call4.me`.
It discovers permission IDs from Cloudflare and preserves existing permissions and restrictions.
The token editor calls Write permissions Edit. Account tokens may be unsupported by some bot
products; use a user token from My Profile if Cloudflare rejects a correctly scoped account token.
To manage another site's committed policy, pass `--policy /path/to/cloudflare.crawlers.json`.

## Public page delivery

`npm run build:site` renders public HTML and Markdown from the existing Hono views into
`dist/site`, copies the public assets, and fingerprints CSS and JavaScript. Wrangler runs
this build automatically before local development, dry runs, and deployments. CI also
builds before checking the generated route manifest and tests. No database or credentials
are used to generate public pages. Paid articles are excluded from the static manifest.

`src/server/static-entry.ts` serves these documents through Cloudflare's cached asset
binding without initializing the application or reading D1. CSS, images, and scripts go
straight to static asset delivery. Native page transitions progressively enhance ordinary
navigation and honor reduced motion. Audio keeps the byte range handler needed for seeking.

Public content is identical for every viewer. Account navigation, counts, and escaped blog
comments load after the page paints from private, uncached live endpoints. Search, top
sorting, subscription feedback, authenticated MCP setup, accounts, payments, OAuth, and
all writes still use the existing server. `?live=1` opens the dynamic page when JavaScript
is disabled or live comments cannot load. First touch cookies remain per visitor; a paid
Reddit landing records its attribution before issuing the visit cookie.

## Blog

`/blog` is markdown files in `src/content/blog` (one per post, listed in `index.ts`, headline image at
`public/static/blog/<slug>.svg`), with Atom and RSS feeds, likes, comments, and paid posts for monthly
supporters. There is no email sign-up form (bots used it to mail strangers); posts are mailed from
`/admin/blog`, for the `ADMIN_EMAILS` accounts, only to readers who subscribed before it was removed.

Related articles use local CPU embeddings, ranked within editorial subjects from
`scripts/related-topics.ts`. After adding an article or changing its SEO title, tags or subject,
run `npm run blog:related`, review the matches in `src/content/blog/related.generated.ts`, and
commit the index. The first run downloads the pinned EmbeddingGemma model; later runs use
`~/.cache/call4me/transformers`. Article text stays local. The site serves the generated index
without model inference. Articles can have fewer than three recommendations when matches
fall below the similarity threshold. `npm test` checks freshness without downloading a model.

## Self-hosting

Fork it, create your own D1 database (`wrangler d1 create callbay`) and put its id and your own hostname in `wrangler.jsonc`.

Local: `npm run db:migrate:local && npm run dev` with a `.dev.vars` holding the same secrets.

## Querying production data (D1)

D1 runs one query at a time per database. A heavy analytical read against the live database (`--remote`), such as a multi-table join, a full-table scan or a report that repeats queries, holds every live call's queries behind it. `wrangler d1 export --remote` is worse: an export blocks all other requests until it finishes.

For analytics, take a snapshot and query it locally:

```bash
npm run d1:snapshot                                     # every table, to /tmp/callbay-snapshot.db
npm run d1:snapshot -- --table calls --table accounts   # just the tables you need
npm run d1:snapshot -- --out /tmp/opencode/callbay.db   # somewhere else

python3 -c 'import sqlite3; print(sqlite3.connect("/tmp/callbay-snapshot.db").execute("SELECT COUNT(*) FROM accounts").fetchall())'
```

`scripts/d1-snapshot.ts` reads each table in rowid pages of about a megabyte over the D1 API, with a pause between pages. Each page costs the database milliseconds (tens at most), so live requests run in between, and the script prints the slowest page per table. A full copy takes about five minutes; `--table` is quicker. It needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, the same as Wrangler. Rows written while it runs may or may not be included, so it is not a point-in-time copy. Tables and indexes are copied; Cloudflare's internal tables are not.

Remove the `.db` file when finished: it contains customer data.

## AI monitoring

Raindrop monitors the live conversation (`callbay_voice_call`), back office model runs
(`callbay_back_office`), and the recap after hangup (`callbay_call_recap`). Each event uses
the account ID as its user ID and the call ID as its conversation ID. Model names, timing,
status, and back office tool spans are included. No phone audio or recording URLs are uploaded.

Add `RAINDROP_WRITE_KEY` to `.dev.vars` locally and configure the same key as a Cloudflare
Worker secret with `npx wrangler secret put RAINDROP_WRITE_KEY`. Optional
`RAINDROP_PROJECT_ID` selects a project slug; unset uses the write key's default project.
Without a write key, monitoring is disabled. `.dev.vars.example` lists these optional settings.

AI inputs and outputs use Raindrop's PII redaction, with call4me's existing masking for
per call secrets applied first. Tool arguments and results appear in redacted back office
AI output. Tool spans contain names, timing, and generic failure status, keeping sensitive
payloads out of unredacted trace attributes. Account names and emails are not sent as user traits.
SDK PII redaction is pattern based and does not guarantee removal of every sensitive detail.

Monitoring runs separately from live audio and tools. Terminal events and queued tool spans
are flushed within the Worker or Durable Object lifetime. An unfinished back office run at
hangup is marked interrupted; later tool results do not reopen the closed monitoring client.

After a call, check the three event names in [Raindrop](https://app.raindrop.ai), with actual
inputs and outputs, the matching account and call IDs, and tool names and durations. A call
that never invokes a back office model has no back office event. Feedback signals, audio
attachments, and agent self diagnostics are not instrumented because the current call flow
has no corresponding feedback controls or diagnostics tools.

For investigation, connect the [Raindrop MCP server](https://mcp.raindrop.ai/mcp) and install
the investigation skill with `npx skills add raindrop-ai/skills --skill raindrop-investigate`.
Connect Slack in Raindrop for alerts. Create a [Raindrop account](https://app.raindrop.ai) if needed.

## License

MIT
