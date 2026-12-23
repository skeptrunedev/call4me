/**
 * `work`, carried on to the end even when the client goes away first. A Worker stops whatever a
 * request was still awaiting once its client disconnects (the log's outcome "canceled"), and only
 * work handed to ctx.waitUntil goes on, for up to 30s more. A change that takes several steps
 * against the carrier and our database, stopped part way, leaves the two disagreeing: on Dec 6 an
 * account's "get a new number" request was dropped by its browser 2s in, after its free number had
 * gone back to the carrier and before the new one was bought, and the account was left with none.
 * Placing a call is the same: its row is written and its credits held before it dials, which takes
 * a few seconds. On Dec 22 an agent's client gave up on POST /api/calls 1.2s in, and the call sat
 * queued, never dialed, until the cron failed it 9 minutes later (call_i0dk9k04c4li36t9).
 */
export function outlive<T>(ctx: Pick<ExecutionContext, 'waitUntil'>, work: Promise<T>): Promise<T> {
  // A failure is the request's to report; the copy kept alive only has to settle.
  ctx.waitUntil(work.catch(() => {}));
  return work;
}
