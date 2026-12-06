/**
 * `work`, carried on to the end even when the client goes away first. A Worker stops whatever a
 * request was still awaiting once its client disconnects (the log's outcome "canceled"), and only
 * work handed to ctx.waitUntil goes on, for up to 30s more. A change that takes several steps
 * against the carrier and our database, stopped part way, leaves the two disagreeing: on Dec 6 an
 * account's "get a new number" request was dropped by its browser 2s in, after its free number had
 * gone back to the carrier and before the new one was bought, and the account was left with none.
 */
export function outlive<T>(ctx: Pick<ExecutionContext, 'waitUntil'>, work: Promise<T>): Promise<T> {
  // A failure is the request's to report; the copy kept alive only has to settle.
  ctx.waitUntil(work.catch(() => {}));
  return work;
}
