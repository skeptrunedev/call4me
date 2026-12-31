import { Hono } from "hono";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { computeMetrics } from "./metrics";
import { postgresBatch } from "./pg";
import type { AccountRow, AcquisitionRow, AutoTopupRow, CallRow, EventRow, LedgerRow, RedditConversionRow, RedditSpendRow, RedditVisitRow, TopupRow } from "../shared/types";

export interface Env {
  HYPERDRIVE?: { connectionString?: string };
  HYPERDRIVE_CACHED?: { connectionString?: string };
  ASSETS: Fetcher;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** Comma-separated emails allowed in, checked again here behind the Access policy. */
  ALLOWED_EMAILS?: string;
  /** Comma-separated account emails that are ours (founders, reviewers) and left out of every metric. */
  INTERNAL_EMAILS?: string;
}

const list = (value?: string) => new Set((value ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));

const app = new Hono<{ Bindings: Env; Variables: { email: string } }>();
const keys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

// Cloudflare Access sits in front of dash.call4.me; the Worker verifies its JWT itself so the data is never
// served on a path Access doesn't cover.
app.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "same-origin");
  c.header("X-Frame-Options", "DENY");
  c.header(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
  const url = new URL(c.req.url);
  if (import.meta.env.DEV && ["localhost", "127.0.0.1"].includes(url.hostname)) {
    c.set("email", "dev@localhost");
    return next();
  }
  const issuer = c.env.ACCESS_TEAM_DOMAIN;
  const audience = c.env.ACCESS_AUD;
  if (!issuer || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) || !audience)
    return c.json({ error: "Authentication is not configured" }, 503);
  const token = c.req.header("Cf-Access-Jwt-Assertion");
  if (!token) return c.json({ error: "Sign in through Cloudflare Access" }, 401);
  try {
    let key = keys.get(issuer);
    if (!key) {
      key = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
      keys.set(issuer, key);
    }
    const { payload } = await jwtVerify(token, key, { issuer, audience, algorithms: ["RS256"], requiredClaims: ["exp", "email"] });
    const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
    if (!list(c.env.ALLOWED_EMAILS).has(email)) return c.json({ error: "This account isn't allowed in" }, 403);
    c.set("email", email);
  } catch {
    return c.json({ error: "Your session has expired. Sign in again." }, 401);
  }
  if (!["GET", "HEAD"].includes(c.req.method)) return c.json({ error: "Read only" }, 405);
  await next();
});

const dashboardQueries = [
  `SELECT a.id, a.email, a.created_at,
     (SELECT r.status FROM reloads r WHERE r.account_id = a.id
        ORDER BY CASE WHEN r.status IN ('canceled', 'incomplete_expired') THEN 1 ELSE 0 END, r.renews_at DESC LIMIT 1) AS reload_status,
     (SELECT CAST(SUM(r.cents) AS BIGINT) FROM reloads r WHERE r.account_id = a.id AND r.status NOT IN ('canceled', 'incomplete_expired')) AS reload_cents,
     (SELECT MIN(r.renews_at) FROM reloads r WHERE r.account_id = a.id AND r.status NOT IN ('canceled', 'incomplete_expired')) AS reload_renews_at,
     a.reddit_first_visit_id, a.reddit_last_visit_id
   FROM accounts a`,
  "SELECT account_id, amount_cents, paid_at, created_at, status, monthly, reddit_visit_id, auto_topup_cents, auto_topup_choice, stripe_session_id FROM topups",
  "SELECT account_id, created_at, direction, status, billed_seconds, cost_cents, json_extract(outcome, '$.result') AS result, answered_at, ended_at, hold_seconds, person_seconds, price_cents, channel, destination_country, zdr FROM calls",
  `SELECT account_id, CAST(SUM(amount_cents) AS BIGINT) AS balance_cents,
     CAST(SUM(CASE WHEN kind = 'adjustment' THEN amount_cents ELSE 0 END) AS BIGINT) AS granted_cents,
     CAST(SUM(CASE WHEN kind IN ('topup', 'reload') THEN amount_cents ELSE 0 END) AS BIGINT) AS funded_cents,
     CAST(-SUM(CASE WHEN kind IN ('call', 'number', 'refund') THEN amount_cents ELSE 0 END) AS BIGINT) AS spent_cents
   FROM ledger GROUP BY account_id`,
  "SELECT id, visitor_id, account_id, campaign_id, campaign_name, ad_group_id, ad_group_name, audience, ad_id, ad_name, creative_id, creative_name, visited_at FROM reddit_visits",
  "SELECT campaign_id, campaign_name, ad_group_id, ad_group_name, ad_id, ad_name, creative_id, creative_name, spend_micros FROM reddit_ad_spend",
  "SELECT conversion_id, event_name, status, attempts, last_http_status, last_error, last_attempt_at, delivered_at, event_at FROM reddit_conversions ORDER BY event_at DESC LIMIT 200",
  "SELECT id, account_id, cents, charged_cents, status, created_at FROM auto_topups",
  "SELECT account_id, name, surface, props, created_at FROM analytics_events WHERE created_at >= (extract(epoch FROM now()) * 1000)::bigint - 7776000000 AND name NOT IN ('page_view', 'ai_fetch')",
  `(SELECT 'source' AS kind, COALESCE(props::jsonb->>'source', '(direct)') AS value, COUNT(*) AS count FROM analytics_events WHERE name = 'page_view' AND created_at >= (extract(epoch FROM now()) * 1000)::bigint - 7776000000 GROUP BY 2 ORDER BY 3 DESC LIMIT 12)
   UNION ALL (SELECT 'page', COALESCE(props::jsonb->>'path', 'unknown'), COUNT(*) FROM analytics_events WHERE name = 'page_view' AND created_at >= (extract(epoch FROM now()) * 1000)::bigint - 7776000000 GROUP BY 2 ORDER BY 3 DESC LIMIT 12)
   UNION ALL (SELECT 'agent', COALESCE(props::jsonb->>'agent', 'unknown'), COUNT(*) FROM analytics_events WHERE name = 'ai_fetch' AND created_at >= (extract(epoch FROM now()) * 1000)::bigint - 7776000000 GROUP BY 2 ORDER BY 3 DESC LIMIT 12)
   UNION ALL (SELECT 'total_view', 'page_views', COUNT(*) FROM analytics_events WHERE name = 'page_view' AND created_at >= (extract(epoch FROM now()) * 1000)::bigint - 7776000000)
   UNION ALL (SELECT 'total_ai', 'ai_fetches', COUNT(*) FROM analytics_events WHERE name = 'ai_fetch' AND created_at >= (extract(epoch FROM now()) * 1000)::bigint - 7776000000)`,
];

app.get("/api/metrics", async (c) => {
  const connectionString = c.env.HYPERDRIVE_CACHED?.connectionString ?? c.env.HYPERDRIVE?.connectionString;
  if (!connectionString) return c.json({ error: "Database is not configured" }, 503);
  const rows = await postgresBatch(connectionString, dashboardQueries);
  const [accounts, topups, calls, ledger, redditVisits, redditSpend, redditConversions, autoTopups, events, acquisitionRows] = rows;
  return c.json(
    computeMetrics(
      {
        accounts: accounts as unknown as AccountRow[],
        topups: topups as unknown as TopupRow[],
        calls: calls as unknown as CallRow[],
        ledger: ledger as unknown as LedgerRow[],
        redditVisits: redditVisits as unknown as RedditVisitRow[],
        redditSpend: redditSpend as unknown as RedditSpendRow[],
        redditConversions: redditConversions as unknown as RedditConversionRow[],
        autoTopups: autoTopups as unknown as AutoTopupRow[],
        events: events as unknown as EventRow[],
        acquisitionRows: acquisitionRows as unknown as AcquisitionRow[],
      },
      list(c.env.INTERNAL_EMAILS),
      Date.now(),
    ),
  );
});

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
