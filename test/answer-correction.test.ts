import assert from 'node:assert/strict';
import test from 'node:test';
import { answerQuestion, callView } from '../src/server/services/call-ops';
import { calls } from '../src/server/services/calls';
import { d1 } from './sqlite-d1';

async function harness() {
  const db = d1();
  await db.prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, created_at, answered_at)
    VALUES ('call_hotel', 'acct_alice', '+14155550100', 'Harbor Hotel', 'Book the free night', '{}', 'in_progress', 0, 1)`).run();
  const sent: Record<string, unknown>[] = [];
  const env = {
    DB: db,
    VOICE_SESSION: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: async (_url: string, init?: RequestInit) => (sent.push(JSON.parse(String(init?.body))), new Response('ok')) }),
    },
  } as unknown as Env;
  const qid = await calls(db).ask('call_hotel', 'What is the code in the latest text from the hotel?');
  return { db, env, sent, qid };
}

test('an answer already given can be corrected while the call is live: the caller gets the new one as a correction', async () => {
  // call_pdrft4gxl0bjtpm2: the hotel said the first verification code was wrong. The user's agent
  // had the newer code at once, but answering the same question again was refused, and the
  // business waited almost 4 minutes until the caller asked a second time.
  const h = await harness();
  const first = await answerQuestion(h.env, 'acct_alice', 'call_hotel', h.qid, '402913');
  assert.equal(first.corrected, false);
  const second = await answerQuestion(h.env, 'acct_alice', 'call_hotel', h.qid, '518260');
  assert.deepEqual({ ...second }, { id: h.qid, question: 'What is the code in the latest text from the hotel?', answer: '518260', corrected: true });
  assert.deepEqual(h.sent.map((b) => [b.answer, b.corrected]), [['402913', false], ['518260', true]]);
  const [q] = await calls(h.db).questions('call_hotel');
  assert.equal(q.answer, '518260');
});

test('sending the same answer again is not passed to the caller a second time', async () => {
  const h = await harness();
  await answerQuestion(h.env, 'acct_alice', 'call_hotel', h.qid, '402913');
  const again = await answerQuestion(h.env, 'acct_alice', 'call_hotel', h.qid, ' 402913 ');
  assert.equal(again.corrected, false);
  assert.equal(h.sent.length, 1);
});

test('a question id the call never asked, or a call that has ended, is still refused', async () => {
  const h = await harness();
  await assert.rejects(answerQuestion(h.env, 'acct_alice', 'call_hotel', 'q_nope', 'yes'), /no question with that id on this call/);
  await h.db.prepare(`UPDATE calls SET status = 'completed', ended_at = 2 WHERE id = 'call_hotel'`).run();
  await assert.rejects(answerQuestion(h.env, 'acct_alice', 'call_hotel', h.qid, 'yes'), /already ended/);
  assert.equal(h.sent.length, 0);
});

test('answered questions keep their ids, so an agent can correct one', async () => {
  const h = await harness();
  await answerQuestion(h.env, 'acct_alice', 'call_hotel', h.qid, '402913');
  const row = (await calls(h.db).forAccount('acct_alice', 'call_hotel'))!;
  const view = callView(row, await calls(h.db).questions('call_hotel'));
  assert.deepEqual(view.answered_questions, [{ id: h.qid, question: 'What is the code in the latest text from the hotel?', answer: '402913' }]);
});
