---
name: call4me
description: Place and follow real phone calls to businesses through call4me's hosted MCP server (appointments, reservations, multi-business quote shopping, store stock checks, pharmacy checks, customer service holds, and international calls in the local language).
---

# call4me

Use the `call4me` MCP server (`https://call4.me/mcp`) when the user asks you to phone a business, check stock, get quotes, wait on hold, or make an international or foreign-language call.

## Workflow

1. **Authenticate if prompted.** Sign in with Google or X over OAuth 2.1 when your client opens the browser, or configure an API key from `https://call4.me/account`.
2. **Check requirements and profile before dialing.**
   - Call `call4me_get_requirements` for the call category and `call4me_get_profile` for saved user details.
   - Ask the user for any missing required details in one concise message before calling `call4me_place_call`.
   - Never fabricate personal details, dates of birth, confirmation codes, or payment information.
3. **Place and follow the call.**
   - Use `call4me_place_call` (or `call4me_schedule_call` for local business hours). Multiple quote or stock-check calls can run in parallel.
   - For sensitive medical, pharmacy, banking, legal, or insurance calls, ask whether to enable `zero_data_retention: true` (1.5x per-minute rate; deletes brief, transcript, outcome, and recording 1 hour after the call ends).
   - Follow progress with `call4me_get_call`. Answer mid-call questions with `call4me_answer_question`, adjust instructions with `call4me_steer_call`, ring the user in with `call4me_connect_me`, and end calls with `call4me_hang_up`.
4. **Report what was actually confirmed.** Summarize dates, prices, confirmation numbers, hold rules, and anything left unconfirmed.

## Rules

- Only call businesses or people expecting the call. Never place telemarketing, cold sales, harassment, emergency (911/N11), or impersonation calls.
- Never instruct the caller to read out credit card numbers, bank details, Social Security numbers, or passwords. Patch the user in with `call4me_connect_me` when the business requires the account holder.
- For foreign-language calls, specify the language in the call goal/brief (Japanese, Spanish, French, German, Italian, Portuguese, Dutch, etc.); the caller runs the full call in that language and returns the transcript.
