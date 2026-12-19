import { sha256Hex } from './keys';

/**
 * A sign-in code one browser sends twice gets the first answer both times.
 *
 * An iPhone fills the code from Mail and can submit the form itself, and a tap on "sign in" submits
 * it again a moment later. The first request spent the code and signed in; the second, whose page is
 * the one the browser shows, was told the code isn't right, and the first one's session never
 * reached the browser. Connecting ChatGPT on an iPhone, one person got that error on both tries
 * (Dec 18, 2026: the second request 897 ms after the first, then 333 ms after it) and never connected.
 *
 * So a code sign-in claims its attempt (the email, the code, the address and the browser) before it
 * spends the code. The same attempt again within REPEAT_WINDOW_MS waits for the first one and gets
 * the cookies it set. Another browser presenting the code still finds it spent.
 */
export const REPEAT_WINDOW_MS = 2 * 60_000;
/** Longest a repeat waits for the first attempt to finish; one takes about half a second. */
const REPEAT_WAIT_MS = 5_000;
const POLL_MS = 200;

/** Which attempt this is: the same email and code from the same address and browser is the same one. */
export const codeAttempt = (email: string, code: string, address: string, browser: string) => sha256Hex([email.trim().toLowerCase(), code, address, browser].join('\n'));

/**
 * Runs `signIn` (better-auth's code sign-in) once per attempt. A repeat answers with the first
 * one's cookies once it has signed in, or signs in itself when the first was refused, so a wrong
 * code is still wrong and a spent one still spent.
 */
export async function signInOnce(db: D1Database, attempt: string, signIn: () => Promise<Response>, now = Date.now): Promise<Response> {
  const at = now();
  const [, claim] = await db.batch([
    db.prepare('DELETE FROM code_sign_ins WHERE expires_at <= ?').bind(at),
    db.prepare('INSERT INTO code_sign_ins (attempt, expires_at) VALUES (?, ?) ON CONFLICT (attempt) DO NOTHING').bind(attempt, at + REPEAT_WINDOW_MS),
  ]);
  if (!claim.meta.changes) return (await firstAnswer(db, attempt, at + REPEAT_WAIT_MS, now)) ?? signIn();
  const release = () => db.prepare('DELETE FROM code_sign_ins WHERE attempt = ?').bind(attempt).run();
  let res: Response;
  try {
    res = await signIn();
  } catch (err) {
    await release();
    throw err;
  }
  if (!res.ok) await release();
  else await db.prepare('UPDATE code_sign_ins SET set_cookie = ? WHERE attempt = ?').bind(JSON.stringify(res.headers.getSetCookie()), attempt).run();
  return res;
}

/** The first attempt's sign-in once it has one, or null when it was refused or is still going at `until`. */
async function firstAnswer(db: D1Database, attempt: string, until: number, now: () => number): Promise<Response | null> {
  for (;;) {
    const row = await db.prepare('SELECT set_cookie FROM code_sign_ins WHERE attempt = ?').bind(attempt).first<{ set_cookie: string | null }>();
    if (!row) return null;
    if (row.set_cookie !== null) {
      const headers = new Headers();
      for (const cookie of JSON.parse(row.set_cookie) as string[]) headers.append('set-cookie', cookie);
      return new Response(null, { headers });
    }
    if (now() >= until) return null;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
