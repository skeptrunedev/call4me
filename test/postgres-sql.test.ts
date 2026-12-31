import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isWriteSql, translateSql } from '../src/server/lib/db';

test('Postgres translator rewrites placeholders, INSERT OR IGNORE and SQLite JSON helpers', () => {
  assert.equal(
    translateSql(`SELECT * FROM calls WHERE account_id = ? AND id = ?1`, 2),
    `SELECT * FROM calls WHERE account_id = $1 AND id = $1`,
  );
  assert.equal(
    translateSql(`INSERT OR IGNORE INTO accounts (id, email) VALUES (?, ?)`, 2),
    `INSERT INTO accounts (id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
  );
  assert.equal(
    translateSql(`SELECT json_extract(outcome, '$.result') AS result FROM calls WHERE json_extract(outcome, '$.result') = ?`, 1),
    `SELECT (((outcome)::jsonb ->> 'result')) AS result FROM calls WHERE (((outcome)::jsonb ->> 'result')) = $1`,
  );
  assert.equal(
    translateSql(`SELECT id FROM calls WHERE id IN (SELECT value FROM json_each(?1))`, 1),
    `SELECT id FROM calls WHERE id IN (SELECT jsonb_array_elements_text(($1)::jsonb) AS value)`,
  );
  assert.equal(
    translateSql(`SELECT 1 WHERE json_extract(?, '$.zero_data_retention') = 1`, 1),
    `SELECT 1 WHERE ((($1)::jsonb ->> 'zero_data_retention') IN ('true', '1'))`,
  );
  assert.match(translateSql(`SELECT DISTINCT date(created_at / 1000, 'unixepoch') FROM calls`, 0), /to_char\(to_timestamp/);
});

test('cutover gate classifies reads and writes', () => {
  assert.equal(isWriteSql('SELECT * FROM accounts'), false);
  assert.equal(isWriteSql('WITH x AS (SELECT 1) SELECT * FROM x'), false);
  assert.equal(isWriteSql('UPDATE calls SET status = ? WHERE id = ?'), true);
  assert.equal(isWriteSql('/* c */ INSERT INTO accounts (id) VALUES (?)'), true);
});

test('millisecond timestamps are bound as bigint so arithmetic with them is not typed int4', () => {
  // Postgres types `$1 - 600000` as int4 and refuses Date.now() (Dec 30, 2026 cutover).
  assert.equal(
    translateSql(`SELECT id FROM accounts WHERE low_balance_refused_at > ?1 - 600000 AND id = ?2`, 2, new Set([1])),
    `SELECT id FROM accounts WHERE low_balance_refused_at > $1::bigint - 600000 AND id = $2`,
  );
  assert.equal(translateSql(`SELECT ? + 1, '?1' AS literal`, 1, new Set([1])), `SELECT $1::bigint + 1, '?1' AS literal`);
});

test('mixed-case aliases keep their case, as on SQLite', () => {
  // Postgres folds `AS cardCustomer` to cardcustomer, and no auto top-up charged after the Dec 30, 2026 cutover.
  assert.equal(
    translateSql(`SELECT COALESCE(a, b) AS cardCustomer, CAST(c AS BIGINT) AS n, 'AS fooBar' AS label FROM t WHERE id = ? ORDER BY cardCustomer, t.cardCustomer`, 1),
    `SELECT COALESCE(a, b) AS "cardCustomer", CAST(c AS BIGINT) AS n, 'AS fooBar' AS label FROM t WHERE id = $1 ORDER BY "cardCustomer", t.cardCustomer`,
  );
});
