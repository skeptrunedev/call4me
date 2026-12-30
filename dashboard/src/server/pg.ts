import { Client, types } from "pg";

types.setTypeParser(20, (value) => Number(value));

/** Run the dashboard's read queries in one transaction on Hyperdrive. */
export async function postgresBatch(connectionString: string, queries: string[]): Promise<unknown[][]> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const results: unknown[][] = [];
    for (const query of queries) {
      const sql = query.replace(/json_extract\(\s*([^,]+?)\s*,\s*'\$\.([A-Za-z0-9_]+)'\s*\)/g, "((($1)::jsonb ->> '$2'))");
      const result = await client.query(sql);
      results.push(result.rows);
    }
    await client.query("COMMIT");
    return results;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}
