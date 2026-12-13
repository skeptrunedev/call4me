-- The unfinished tasks an incoming call was offered (services/dialer.ts answerInbound), as a JSON list
-- of their call ids, in the order the line heard them. An incoming call is filed as a task's callback
-- up front only when it comes from the number that task went to; from any other number, the recap
-- (routes/webhooks.ts writeRecap) files it under the one of these its caller turned out to be about,
-- if any. Before this, a lone open task claimed every caller: a customer's wife trying his line was
-- answered and filed as the store he'd called two weeks before (call_i6sxvcl2liqbsw7w, Dec 13, 2026).
ALTER TABLE calls ADD COLUMN callback_tasks TEXT;
