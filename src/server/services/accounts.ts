import { newId, now } from '../lib/ids';
import { keyHint, newApiKey, normalizeKey, sealKey, sha256Hex, unsealKey } from '../lib/keys';
import { recordEvent } from './events';

export interface Account {
  id: string;
  email: string;
  display_name: string | null;
  key_prefix: string | null;
  created_at: number;
  /** gtag's client id from the account's latest signed-in browser (lib/ga.ts). */
  ga_client_id: string | null;
  /** When GA was sent this account's sign_up; null until its first tracked activity. */
  ga_signup_at: number | null;
  /** Latest GA session the account was seen in, so a new session can report a login once. */
  ga_last_session_id: string | null;
  /** Meta's browser id and latest ad click from the account's signed-in browser (lib/meta.ts). */
  meta_fbp: string | null;
  meta_fbc: string | null;
  /** Where the account first came from, as JSON (lib/first-touch.ts); null until a browser shows it. */
  first_touch: string | null;
  /** Our recorded paid Reddit visits, distinct from Reddit's own click/view attribution. */
  reddit_first_visit_id: string | null;
  reddit_last_visit_id: string | null;
  /** Approved for business-to-business sales and outreach calls (migrations/0036); 0 for everyone else. */
  sales_calls: number;
  /** What they say they asked their AI or searched for when they found call4me (migrations/0040); null until answered. */
  found_via: string | null;
  /** 1 when calls are made with zero data retention (services/zdr.ts), at 1.5x the price; 0 by default. */
  zdr: number;
  /** 1 when spending is never held back for credits (migrations/0048, fundsOf); 0 for everyone else. */
  unmetered: number;
  /** 1 when call4me answers calls to the account's numbers (migrations/0050, answerInbound); 0 turns them all away. */
  answer_calls: number;
  /** Since when each call call4me answers is emailed to the account (services/incoming-emails.ts): from signup, unless turned off; null while it's off. */
  incoming_call_emails_since: number | null;
  /** 1 once the account turned those emails on or off itself: only then is a call with zero data retention emailed. */
  incoming_call_emails_chosen: number;
  /** Auto top-up settings, read with the account so balance/account pages do not query them again. */
  auto_topup_cents: number | null;
  auto_topup_below_cents: number | null;
  auto_topup_card: string | null;
  auto_topup_error: string | null;
}

/** The columns every Account is read with. */
export const ACCOUNT_FIELDS = [
  'id', 'email', 'display_name', 'key_prefix', 'created_at', 'ga_client_id', 'ga_signup_at', 'ga_last_session_id', 'meta_fbp', 'meta_fbc',
  'first_touch', 'reddit_first_visit_id', 'reddit_last_visit_id', 'sales_calls', 'found_via', 'zdr', 'unmetered', 'answer_calls', 'incoming_call_emails_since', 'incoming_call_emails_chosen',
  'auto_topup_cents', 'auto_topup_below_cents', 'auto_topup_card', 'auto_topup_error',
] as const;
export const ACCOUNT_COLUMNS = ACCOUNT_FIELDS.join(', ');

/**
 * What the account can spend: its balance, or without limit when it is unmetered. Call lengths and
 * extensions are sized from this, never from the balance itself, which an unmetered account runs
 * below zero; the balance stays what is shown.
 */
export const fundsOf = (account: Pick<Account, 'unmetered'>, balanceCents: number): number => (account.unmetered ? Number.POSITIVE_INFINITY : balanceCents);

export type LedgerKind = 'topup' | 'reload' | 'hold' | 'release' | 'call' | 'refund' | 'adjustment' | 'number';

export function accounts(db: D1Database) {
  return {
    /**
     * The account a presented key belongs to, after undoing what clients do to keys in transit
     * (normalizeKey). A key with no sealed copy, made outside the Worker (scripts/install-prompt.ts)
     * or before keys were sealed, is sealed under `secret` here, the one time the Worker sees it:
     * otherwise promptKey would replace it, and break every agent using it, on the account's next
     * page load.
     */
    async byKey(key: string, secret: string): Promise<Account | null> {
      const presented = normalizeKey(key);
      const hash = await sha256Hex(presented);
      const row = await db.prepare(`SELECT ${ACCOUNT_COLUMNS}, key_sealed IS NULL AS unsealed FROM accounts WHERE key_hash = ?`).bind(hash).first<Account & { unsealed: number }>();
      if (!row) return null;
      const { unsealed, ...account } = row;
      if (unsealed) {
        await db.prepare(`UPDATE accounts SET key_sealed = ? WHERE id = ? AND key_hash = ? AND key_sealed IS NULL`).bind(await sealKey(secret, presented), account.id, hash).run();
      }
      return account;
    },

    async byId(id: string): Promise<Account | null> {
      return this.byIdStatement(id).first<Account>();
    },

    /** byId's statement, to read in a batch with others. */
    byIdStatement(id: string): D1PreparedStatement {
      return db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ?`).bind(id);
    },

    async byEmail(email: string): Promise<Account | null> {
      return db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE email = ?`).bind(email.toLowerCase()).first<Account>();
    },

    /** The account for this email, created (without a key) if it does not exist yet. */
    async ensure(email: string): Promise<Account> {
      const normalized = email.trim().toLowerCase();
      await db.prepare(`INSERT OR IGNORE INTO accounts (id, email, created_at, incoming_call_emails_since) VALUES (?1, ?2, ?3, ?3)`).bind(newId(), normalized, now()).run();
      return (await this.byEmail(normalized))!;
    },

    /** Turn zero data retention on or off for calls placed or answered from now on. */
    async setZdr(accountId: string, on: boolean): Promise<void> {
      await db.prepare(`UPDATE accounts SET zdr = ? WHERE id = ?`).bind(on ? 1 : 0, accountId).run();
    },

    /** Answer calls to the account's numbers, or turn every one away with a busy signal. */
    async setAnswerCalls(accountId: string, on: boolean): Promise<void> {
      await db.prepare(`UPDATE accounts SET answer_calls = ? WHERE id = ?`).bind(on ? 1 : 0, accountId).run();
    },

    /** Email each call call4me answers from now on, or stop. Turning it on again keeps when it first was. */
    async setIncomingCallEmails(accountId: string, on: boolean, at = now()): Promise<void> {
      await db.prepare(`UPDATE accounts SET incoming_call_emails_chosen = 1, incoming_call_emails_since = CASE WHEN ? THEN COALESCE(incoming_call_emails_since, ?) ELSE NULL END WHERE id = ?`).bind(on ? 1 : 0, at, accountId).run();
    },

    async saveFoundVia(accountId: string, text: string): Promise<void> {
      await db.prepare(`UPDATE accounts SET found_via = ? WHERE id = ?`).bind(text, accountId).run();
    },

    /** Replace the account's API key; the old one stops working. `secret` seals the stored copy. */
    async rotateKey(accountId: string, secret: string): Promise<string> {
      const key = newApiKey();
      await db
        .prepare(`UPDATE accounts SET key_hash = ?, key_prefix = ?, key_sealed = ? WHERE id = ?`)
        .bind(await sha256Hex(key), keyHint(key), await sealKey(secret, key), accountId)
        .run();
      await recordEvent({ DB: db }, { accountId, name: 'api_key_rotated' });
      return key;
    },

    /**
     * The key the site puts into this account's copy prompts: its current key, recovered from
     * the sealed copy. An account without a recoverable key (none yet, or one issued before keys
     * were sealed) gets a new one; concurrent page loads race on the guard and all show the winner.
     */
    async promptKey(accountId: string, secret: string): Promise<string> {
      const row = await db.prepare(`SELECT key_sealed FROM accounts WHERE id = ?`).bind(accountId).first<{ key_sealed: string | null }>();
      const current = row?.key_sealed ? await unsealKey(secret, row.key_sealed) : null;
      if (current) return current;
      const key = newApiKey();
      const r = await db
        // IS NOT DISTINCT FROM, not SQLite's "IS ?": Postgres refuses a parameter after IS, which
        // broke the account page for every account without a sealed key after the cutover (Dec 30).
        .prepare(`UPDATE accounts SET key_hash = ?, key_prefix = ?, key_sealed = ? WHERE id = ? AND key_sealed IS NOT DISTINCT FROM ?`)
        .bind(await sha256Hex(key), keyHint(key), await sealKey(secret, key), accountId, row?.key_sealed ?? null)
        .run();
      if ((r.meta.changes ?? 0) > 0) {
        await recordEvent({ DB: db }, { accountId, name: 'api_key_created' });
        return key;
      }
      return this.promptKey(accountId, secret);
    },

    async setDisplayName(accountId: string, name: string | null): Promise<void> {
      await db.prepare(`UPDATE accounts SET display_name = ? WHERE id = ?`).bind(name, accountId).run();
    },

    async balanceCents(accountId: string): Promise<number> {
      const row = await this.balanceStatement(accountId).first<{ b: number }>();
      return row?.b ?? 0;
    },

    /** balanceCents's statement, to read in a batch with others: one row, the balance as b. */
    balanceStatement(accountId: string): D1PreparedStatement {
      return db.prepare(`SELECT CAST(COALESCE(SUM(amount_cents), 0) AS BIGINT) AS b FROM ledger WHERE account_id = ?`).bind(accountId);
    },

    /** fundsOf for an account known only by id: what it can spend now. */
    async fundsCents(accountId: string): Promise<number> {
      const row = await db
        .prepare(`SELECT (SELECT unmetered FROM accounts WHERE id = ?1) AS unmetered, CAST(COALESCE(SUM(amount_cents), 0) AS BIGINT) AS b FROM ledger WHERE account_id = ?1`)
        .bind(accountId)
        .first<{ unmetered: number | null; b: number }>();
      return fundsOf({ unmetered: row?.unmetered ?? 0 }, row?.b ?? 0);
    },

    /** Idempotent on `ref`: returns false if this entry was already recorded. */
    async post(accountId: string, amountCents: number, kind: LedgerKind, ref: string, note?: string): Promise<boolean> {
      const r = await db
        .prepare(`INSERT OR IGNORE INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(newId(), accountId, amountCents, kind, ref, note ?? null, now())
        .run();
      return (r.meta.changes ?? 0) > 0;
    },

    /**
     * Take `cents` out of the balance only if the balance covers it (or the account is unmetered),
     * in one statement so two concurrent calls cannot both spend the same credits. False when the
     * balance is short.
     */
    async hold(accountId: string, cents: number, ref: string, note: string): Promise<boolean> {
      return this.spend(accountId, cents, 'hold', ref, note);
    },

    /** Take `cents` out as `kind` only if the balance covers it (see hold). False when short or already recorded. */
    async spend(accountId: string, cents: number, kind: LedgerKind, ref: string, note: string): Promise<boolean> {
      const r = await this.spendStatement(accountId, cents, kind, ref, note).run();
      return (r.meta.changes ?? 0) > 0;
    },

    /**
     * spend's statement, to run in a batch with what the credits pay for (it changes no row when
     * short). An unmetered account always spends, and its balance goes below zero.
     */
    spendStatement(accountId: string, cents: number, kind: LedgerKind, ref: string, note: string): D1PreparedStatement {
      return db
        .prepare(
          `INSERT OR IGNORE INTO ledger (id, account_id, amount_cents, kind, ref, note, created_at)
           SELECT ?1, ?2, -CAST(?3 AS BIGINT), ?4, ?5, ?6, ?7
           WHERE (SELECT unmetered FROM accounts WHERE id = ?2) = 1
              OR (SELECT COALESCE(SUM(amount_cents), 0) FROM ledger WHERE account_id = ?2) >= CAST(?3 AS BIGINT)`,
        )
        .bind(newId(), accountId, cents, kind, ref, note, now());
    },

    /** Turn unlimited spending on or off (migrations/0048). */
    async setUnmetered(accountId: string, on: boolean): Promise<void> {
      await db.prepare(`UPDATE accounts SET unmetered = ? WHERE id = ?`).bind(on ? 1 : 0, accountId).run();
    },

    async ledger(accountId: string, limit = 50) {
      const { results } = await db
        .prepare(`SELECT amount_cents, kind, ref, note, created_at FROM ledger WHERE account_id = ? ORDER BY created_at DESC LIMIT ?`)
        .bind(accountId, limit)
        .all<{ amount_cents: number; kind: LedgerKind; ref: string; note: string | null; created_at: number }>();
      return results;
    },
  };
}

export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
