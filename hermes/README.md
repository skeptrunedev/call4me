# call4me for Hermes Agent

Place real outbound phone calls from [Hermes Agent](https://github.com/NousResearch/hermes-agent) through [call4me](https://call4.me)'s hosted MCP server (`https://call4.me/mcp`).

Your agent can book appointments and restaurant tables, call multiple businesses in parallel for price quotes or store stock checks, wait on hold with airlines or customer service, call pharmacies, or place international calls in the local language — and ring your phone to join when a person answers.

## Install

```bash
hermes plugins install call4me
hermes mcp login call4me
```

Sign in with Google or X when prompted, load prepaid credits from $10 at [call4.me](https://call4.me/#buy) (no subscription required), and ask Hermes to make a call.

## Pricing & Coverage

- **$0.25/min** from pickup for the US, Canada, the UK, all EU/EEA countries, and Switzerland (from your free US call4me number).
- **Half price on hold**; unanswered, busy, and failed calls are **free**.
- Higher-rate destinations (e.g., UAE and Japan at $0.40/min, China at $1.15/min) are listed at [call4.me/pricing](https://call4.me/pricing) and returned by `call4me_get_balance`.
- **Optional Zero Data Retention (1.5x per-minute rate):** deletes the call brief, business name, goal, transcript, outcome, mid-call Q&A, and Telnyx recording 1 hour after the call ends, and skips third-party monitoring.

## Disclosure

- **Hosted-only configuration package:** This plugin ships `plugin.json`, `mcp.json`, and `skills/call4me/SKILL.md` only. No local Python code, shell commands, background processes, file writes, telemetry, or self-updater run on your machine.
- **Network & billing:** Every tool call goes over HTTPS to `https://call4.me/mcp` using Hermes's OAuth 2.1 login (`hermes mcp login call4me`). Outbound calls are placed through call4me and billed to your prepaid call4me credit balance.
- **Approval gate:** The server is declared `trust: untrusted` in `plugin.json`, so write-capable tools (such as placing, scheduling, steering, or ending calls, or buying numbers) request approval in Hermes and fail closed in unattended runs.
- **Acceptable use:** Bookings, appointments, quotes, stock checks, and business inquiries only. No telemarketing, impersonation, or emergency numbers. See [call4.me/rules](https://call4.me/rules) and [call4.me/privacy](https://call4.me/privacy).
