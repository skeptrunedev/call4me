---
name: call4me
description: Place and follow real phone calls to businesses through call4me's hosted MCP server (appointments, reservations, multi-business quote shopping, store stock checks, pharmacy checks, customer service holds, and international calls in the local language).
---

# call4me

Use the `call4me` MCP server (`https://call4.me/mcp`) when the user asks you to phone a business, check stock, get quotes, wait on hold, or make an international or foreign-language call.

## Workflow

1. **Sign in first if prompted.** Run `hermes mcp login call4me` (OAuth 2.1 with Google or X) if the server returns an authentication challenge.
2. **Check requirements and profile before dialing.**
   - Call `call4me_get_requirements` for the call category and `call4me_get_profile` for saved user details.
   - Ask the user for any missing required details in one concise message before calling `call4me_place_call`.
   - Never fabricate personal details, dates of birth, confirmation codes, or payment information.
3. **Place and follow the call.**
   - Use `call4me_place_call` (or `call4me_schedule_call` for local business hours). Multiple quote or stock-check calls can run in parallel.
   - For sensitive medical, pharmacy, banking, legal, or insurance calls, ask whether to enable `zero_data_retention: true` (1.5x per-minute rate; deletes brief, transcript, outcome, and recording 1 hour after the call ends).
   - Follow progress with `call4me_get_call`. If the business asks a question mid-call, answer via `call4me_answer_question` (asking the user if you don't know). Use `call4me_steer_call` to adjust instructions live, `call4me_connect_me` to ring the user in, and `call4me_hang_up` to end the call.
4. **Report the outcome clearly.** Summarize what the business actually confirmed (dates, prices, confirmation numbers, hold rules, or next steps) and note anything left unconfirmed.

## Rules

- Only call businesses or people expecting the call. Never place telemarketing, cold sales, harassment, emergency (911/N11), or impersonation calls.
- Never instruct the caller to read out credit card numbers, bank account details, Social Security numbers, or passwords. Patch the user in with `call4me_connect_me` when the business requires the account holder.
- For foreign-language calls, specify the language in the call goal/brief (for example, Japanese, Spanish, French, German, Italian, Portuguese, or Dutch); the caller will run the full call in that language and return the transcript.
