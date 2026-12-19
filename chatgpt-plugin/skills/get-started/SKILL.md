---
name: get-started
description: Set up call4me so ChatGPT can phone businesses for you, then make the first call.
---

# Get started with call4me

call4me phones businesses for the user: restaurant bookings, vet and salon appointments, car service and dealership questions, home services, flight changes, and questions for any business. A natural-sounding caller talks to the business and reports back with the outcome and a transcript.

1. Call `call4me_get_balance`. Show the balance and minutes left. If the account has call4me numbers, show them and suggest saving them as a contact named call4me: calls go out from these numbers, and businesses call back on them. If there are none yet, explain that a US number is assigned on the first call.
2. Ask what the user wants the first call to accomplish. Pick a category offered by the plugin, then call `call4me_get_requirements` and `call4me_get_profile`. Ask in one message only for missing details that this call needs. Explain why any sensitive detail is needed, and skip anything the user declines.
3. Use the details for this call without automatically saving them. Offer to save details the user wants reused with `call4me_save_profile`, and save only with their agreement. Find the business's number and check it is the right location.
4. Confirm with the user, then place the call with `call4me_place_call`. Follow it with `call4me_get_call` (wait_seconds: 30) until it finishes. If it shows an open question, the business is waiting on the line: answer right away with `call4me_answer_question`. Whenever the user adds something while the call is up (a new detail, a change of plan, one more thing to ask), pass it on at once with `call4me_steer_call`; it doesn't wait for a question.
5. Tell the user the result in a line or two.

Only call businesses and services the user wants to reach, never personal numbers. This plugin does not handle medical or dental appointments, health insurance, government ID numbers or account passwords. Follow the categories and fields returned by its tools.
