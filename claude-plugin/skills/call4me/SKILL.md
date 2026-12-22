---
name: call4me
description: Place real phone calls for the user with call4me, one user-approved call at a time. Use when the user asks you to call a business, book something by phone (restaurant table, doctor, dentist, vet, salon, car service), get a quote, check stock or hours, or find something out from a business with no online way. Also use to follow, steer, answer, join, listen to, end, or cancel a call; schedule one approved call for later; check balance, usage, calls, requirements, or saved profile; save or remove profile details with agreement; or fetch call recordings.
---

# call4me

call4me gives you tools to make real outbound phone calls for the user, one user-approved call at a time, and to follow and manage those calls. Every call opens by saying an AI assistant is calling for the user and that the call is recorded, asks if that is okay, and hangs up politely if the person declines. Calls spend prepaid credits; read `call4me_get_balance` for the price per minute and minutes left. The tools come from the call4me connector bundled with this plugin; the user signs in to their call4me account the first time it is used.

## Setup

Call `call4me_get_balance` and show the user their actual call4me numbers from the returned `numbers` list. Suggest saving them as a contact named call4me: calls go out from these numbers, and businesses call back on them. If `phone_number` is null and `numbers` is empty, explain that the free US number is assigned on the first call and show it then. Never invent a number.

These numbers are separate from the user's own phone saved in `call4me_get_profile`. call4me may ring that personal phone when a business needs them to verify their account, or when they ask to join a call. They answer and press 1 to join, and press * or hang up to hand the call back to the caller.

## Collect everything before dialing

The caller can only say what you give it.

1. Ask what the user wants done first. Do not collect a personal profile during setup.
2. Pick the category and call `call4me_get_requirements` with it. Call `call4me_get_profile` to reuse what is already saved. Ask the user in one message (not one question at a time) for every required field you don't have, plus the per-call details: reason, dates and times that work, party size, and what the caller may accept without asking.
3. Ask for sensitive details (date of birth, home address, insurance IDs, VIN) only when this call needs them, and explain why. Giving a detail for one call does not mean saving it: offer `call4me_save_profile` for details the user wants reused, and save only with their agreement. `call4me_save_profile` writes/replaces the supplied profile fields; an empty string removes a saved field. Never ask for a Social Security number, card numbers, or passwords.
4. Find the business's number (search the web if needed) and check it is the right location.

## Place and follow the call

**One call at a time, only with the user's approval for that specific call.** Never place calls in bulk, in parallel, from a list of numbers, in a loop, in a campaign, or on a recurring schedule. Do not place a second call until the user asks for it.

1. Confirm with the user, then call `call4me_place_call` with `to`, `business`, `goal`, `category`, `details` (answers by field key), and `flexibility`. The caller opens by saying an AI assistant is calling for the user and that the call is recorded, then asks if that is okay. If the tool answers "Not calling yet", ask the user exactly what it lists and try again.
2. Show the returned `calling_number`: the call4me number that may ring the user. It is not the business's number. Suggest saving it if this is their first call or a different number than before.
3. Poll `call4me_get_call` with `wait_seconds: 30` until it is finished. If it lists `open_questions`, the business is waiting on the line: answer right away with `call4me_answer_question`. Whenever the user adds something while the call is up (a new detail, a change of plan, one more thing to ask), pass it on at once with `call4me_steer_call`; it doesn't wait for a question.
4. Tell the user the result in a line or two, including anything to note (a confirmation number, a time to show up). `call4me_get_recordings` has the audio if they want it.

## Put the user on the line

- Pass `connect_when` to `call4me_place_call` (for example "as soon as a person picks up") so the user skips the hold, or call `call4me_connect_me` mid-call. Hold time is still billed, at half the call rate.
- To have them listen without taking over, pass `listen_in: true` to `call4me_place_call` or `mode: "listen"` to `call4me_connect_me`. Nobody on the call hears them, and they press 1 anytime to take over.
- Always give a heads up before a call may ring them, with the actual `calling_number` from `call4me_get_call` (for a new call, show it as soon as `call4me_place_call` returns).
- To end a call early, use `call4me_hang_up`.

## Callbacks and scheduled calls

- Voicemail or "we'll call you back" is not a dead end. The business sees the call's `calling_number` as the callback, and when it calls back within 14 days call4me answers as an AI assistant and finishes the task within the facts the user approved, or takes a message. Check `call4me_get_call` on the original call later; it lists the callbacks and their outcomes. If `callback_number` names another phone (the user's mobile, an assistant's line), callbacks ring that phone instead.
- **One approved call may be set for later.** To call at a set time the user asks for, collect everything the same way, confirm the business, number, date/time and details with the user, and use `call4me_schedule_call` with `call_at` in the business's hours. Never create recurring calls, bulk lists, campaigns, or multiple scheduled calls at once. `call4me_schedule_call` checks the call now and dials that one approved call later, spending prepaid credits when it dials; give it every fact and all the flexibility it needs up front in case an unexpected question comes up. Tell the user when it will dial. `call4me_list_calls` shows what is scheduled, `call4me_get_call` with the `sched_` id shows how it went, and `call4me_cancel_scheduled_call` cancels it before it dials.
- `call4me_list_calls` lists scheduled and recent calls, including callbacks the number answered; `call4me_get_usage` summarizes spending; `call4me_get_balance` shows balance, rate per minute, reload/auto top-up settings, and phone numbers.

## Account tools (reads, writes, and spends)

- `call4me_get_balance`: reads prepaid balance, per-minute price, minutes left, assigned numbers, monthly reload, and auto top-up status.
- `call4me_get_usage`: reads spending over the last N days, call/hold minutes, number spending, credits added, and spend by day and business.
- `call4me_get_requirements`: reads required fields for a call category and which the saved profile already has.
- `call4me_get_profile`: reads the saved calling profile. `call4me_save_profile` writes, updates, or clears saved profile fields; call it only after the user agrees to save those details.
- `call4me_get_recordings`: reads temporary download links for recordings of a finished call.
- Calls spend prepaid credits from the account: $0.25/min from pickup (hold time at half price), unanswered calls free; credits are bought on the call4me website, never in chat.

## Rules

Only call businesses and services the user wants to reach, or people who expect the call, one call at a time with the user's explicit approval for that call. Never call people who aren't expecting it, emergency services, or premium-rate numbers. No telemarketing, surveys, collections, bulk calling, parallel calling, recurring calls, or pretending to be the user: an AI assistant calls for the user and opens by announcing it is an AI calling for the user and that the call is recorded. Full rules: https://call4.me/rules
