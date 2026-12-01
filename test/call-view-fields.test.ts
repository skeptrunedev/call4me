import assert from 'node:assert/strict';
import test from 'node:test';
import { callOutput } from '../src/server/lib/call-schema';
import { callView } from '../src/server/services/call-ops';
import { calls } from '../src/server/services/calls';
import { d1 } from './sqlite-d1';

/**
 * A customer's assistant reads get_call and list_calls by the OpenAPI document: five fields the
 * calls returned were missing from it, and the business's number came only as "(617) 349-3481".
 */
test('every field get_call and list_calls return is documented, and the number comes in E.164 too', async () => {
  const db = d1();
  await db.prepare(
    `INSERT INTO calls (id, account_id, direction, to_number, business, goal, brief, status, created_at) VALUES ('call_a', 'acct_alice', 'outbound', '+16173493481', 'Example Clinic', 'hours', '{}', 'completed', 0)`,
  ).run();
  const view = callView((await calls(db).byId('call_a'))!, []);
  assert.equal(view.number, '(617) 349-3481');
  assert.equal(view.number_e164, '+16173493481');
  const documented = Object.keys(callOutput.shape);
  assert.deepEqual(Object.keys(view).filter((k) => !documented.includes(k)), []);
  callOutput.parse(view);
});
