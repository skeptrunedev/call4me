/**
 * What a call's session spent itself on, as counts and sizes, never content, logged once a stretch
 * (TALLY_MS). On Dec 4 two calls on long holds had their session reset for running over the CPU
 * limit ("Durable Object exceeded its CPU time limit and was reset"): call_m6wmc7qnh26u51v7 17
 * minutes in, call_ohvdr5sboeplfb14 27 minutes in. Each time one invocation spent 32.6s of CPU in
 * about 47s, against ~0.16s in each 20s before it, and nothing in the log said on what. Every event
 * the session takes in, every message it sends and every timer it runs is counted here, so the
 * lines before a reset show which one flooded or ran away, and the lines after a stream is
 * reattached show whether it carries the call's audio.
 *
 * Date.now() in a Worker stands still while code runs and moves on at I/O, so time spent inside a
 * handler can't be measured from it. How late a once-a-second timer fires can: it is how long the
 * session was too busy to get to it.
 */
export const TALLY_MS = 10_000;

/** Event and message types come from Telnyx and OpenAI: anything but a plain name is counted as "other", so nothing else they send can reach the log. */
const TYPE = /^[a-z_.-]{1,64}$/i;

/** What to count for an event of `type` from outside, such as \`kind('live', ev.type)\`. */
export function kind(source: string, type: unknown): string {
  return `${source} ${typeof type === 'string' && TYPE.test(type) ? type : 'other'}`;
}

export class Tally {
  private counts = new Map<string, { n: number; bytes: number }>();
  private since: number | null = null;
  private lateMs = 0;

  /** One `what` at `now`, of `bytes`: a name of ours, or one from kind(). Once a stretch has passed, returns its line to log and starts the next. */
  add(what: string, now: number, bytes = 0): string | null {
    const c = this.counts.get(what);
    if (c) {
      c.n++;
      c.bytes += bytes;
    } else this.counts.set(what, { n: 1, bytes });
    if (this.since === null) this.since = now;
    if (now - this.since < TALLY_MS) return null;
    return this.take(now);
  }

  /** A once-a-second timer fired `ms` after it was due. */
  late(ms: number): void {
    this.lateMs = Math.max(this.lateMs, ms);
  }

  private take(now: number): string {
    const parts = [...this.counts].sort((a, b) => b[1].n - a[1].n).map(([what, c]) => `${what} ${c.n}${c.bytes ? ` (${kb(c.bytes)})` : ''}`);
    const line = `tally over ${((now - this.since!) / 1000).toFixed(1)}s, timers up to ${this.lateMs}ms late: ${parts.join(', ')}`;
    this.counts.clear();
    this.since = now;
    this.lateMs = 0;
    return line;
  }
}

function kb(bytes: number): string {
  return bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`;
}
