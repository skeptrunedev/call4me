# D1 -> PlanetScale Postgres cutover

Staging already runs on PlanetScale Postgres (Hyperdrive `callbay-staging`, database `postgres`).
Production keeps D1 until the cutover below; production Postgres is the `callbay_prod` database in
the same PlanetScale cluster (Hyperdrive `callbay-production`, `5e42cc682a0741879ba77a0706270461`).

## How the cutover works

The deployed Workers follow a small control row, `settings.db_mode`, in production D1:

- `d1` (or no row): every read and write uses D1. This is the default after pre-deploying the
  cutover code.
- `gate`: reads continue on D1; writes wait in the Worker (up to 300s) until the mode changes.
  Non-GET site requests are held at the middleware. Reads and static pages stay up.
- `pg`: every read and write uses `callbay_prod` through Hyperdrive. Waiting writes resume there
  too. Auth switches to its Postgres handle once a request observes `pg`.

`scripts/pg-cutover.ts` (`npm run pg:cutover`) toggles `db_mode` and runs the final copy:

- `status | gate | flip | rollback`
- `snapshot --out FILE [--database callbay]` — fast D1 snapshot with no inter-page pause
- `load --snapshot FILE` — full replacement into `DATABASE_URL` (schema must already exist)
- `verify --snapshot FILE` — row counts and canonical per-table SHA-256 comparison
- `all --out FILE` — gate -> fast snapshot -> load -> verify -> flip (does not flip on failure)

## Pre-cutover (do ahead of time)

1. Confirm staging is still healthy on Postgres:
   - `curl -s https://callbay-staging.nick-k.workers.dev/api/site-data`
   - `/api/auth/jwks` and a staging call test (`npm run staging:time-limit-test`)
2. Ensure `callbay_prod` has the current schema:
   - `set -a; . ~/.config/callbay/pg-prod.env; set +a`
   - `npm run db:migrate:pg -- --migrate` (new databases: `-- --schema --migrate`)
3. Pre-deploy the cutover-capable production Workers while they still default to D1:
   - Uncomment the `hyperdrive` binding and `CUTOVER_CONTROL: "1"` var in `wrangler.jsonc`
     and the `hyperdrive` binding in `wrangler.voice.jsonc` (comments in both files have the
     production Hyperdrive id).
   - Deploy the site (`npm run deploy` or `npx wrangler deploy` after the voice contract matches).
   - Wait for **no live call**, then deploy the voice Worker (`scripts/deploy-voice.sh`) so its
     Durable Objects pick up the Hyperdrive binding. A voice deploy resets Durable Objects.
4. Check `npm run pg:cutover -- status` prints `d1`.
5. Rehearse the data path into `callbay_prod` from a production snapshot (no gate, no flip):
   ```bash
   npm run d1:snapshot -- --out /tmp/callbay-prod-snapshot.db   # ~5 min, safe for live D1
   set -a; . ~/.config/callbay/pg-prod.env; set +a
   npm run db:migrate:pg -- --snapshot /tmp/callbay-prod-snapshot.db
   npm run db:verify:pg -- --snapshot /tmp/callbay-prod-snapshot.db
   rm /tmp/callbay-prod-snapshot.db
   ```
   This leaves `callbay_prod` warm with production data before the cutover window.

## Rehearsal results (2026-12-30)

- Production snapshot (paused, live-safe): 4 min 30s; 153,950 rows / 192 MB, 58 tables.
- Load into `callbay_prod`: 59s; row count + canonical SHA-256 verify: 9s, all 58 tables matched.
- Fast snapshot (`--fast`) of production: 2m12s.
- Full `pg:cutover all` rehearsed end-to-end on staging D1 -> local Postgres: 65s, all 58 tables verified, flip applied.
- Expected production write gate with the current local-runner copy: ~3.5–4 minutes (reads stay up; writes wait). If a shorter gate is required, run the copy from a Cloudflare-hosted runner or optimize `pg-migrate` with COPY before cutover.

## Cutover window

Choose a quiet period and confirm there is no call in progress:

```bash
npx wrangler d1 execute callbay --remote --command "SELECT COUNT(*) AS live FROM calls WHERE status IN ('queued','dialing','in_progress')"
```

Then run the gated copy and flip (keep the target prod env loaded):

```bash
set -a; . ~/.config/callbay/pg-prod.env; set +a
npm run pg:cutover -- all --out /tmp/callbay-cutover.db --database callbay
rm /tmp/callbay-cutover.db
```

`all` closes the gate, waits 2s for in-flight requests to observe it, takes a fast snapshot, loads
`callbay_prod` as a full replacement, verifies every table's count and row hash, then sets
`db_mode=pg`. If any step before the flip fails, writes stay gated: run
`npm run pg:cutover -- rollback` to release them back to D1 and investigate.

Immediately verify production:

- `curl -s https://call4.me/api/site-data`
- `curl -s https://call4.me/api/auth/jwks`
- place one real check or exercise a signed-in account page, then check a new row in `callbay_prod`
- watch `cflogs query -w callbay -q "error"` and `call4me-voice` for Postgres errors

## Rollback

Before the cutover, `npm run pg:cutover -- rollback` set `db_mode=d1` and Workers followed it on their
next database operation. After the 2026-12-30 cutover, `CUTOVER_CONTROL` was removed and Workers
always use Postgres when `HYPERDRIVE` is bound, so `db_mode` is only a legacy control row. Any writes
made on Postgres after the flip are not replayed to D1. Roll back only by forward-fixing on Postgres,
or (for a catastrophic early failure) re-enabling `CUTOVER_CONTROL`, deploying both Workers, and then
setting `db_mode=d1`. D1 stays untouched and read-only after the flip.

## After cutover

Keep the D1 database untouched through a burn-in period (24-48h). Then:

1. Future schema changes go in `postgres/migrations/` and apply with
   `npm run db:migrate:pg -- --migrate` (CI's `postgres-schema` job checks the schema applies).
2. Move local development to Postgres/Hyperdrive, then remove the inert `d1_databases` bindings and
   retire the old `migrations/` D1 runner.
3. Delete the old production and staging D1 databases once the burn-in has passed and no rollback is
   wanted.

## Cutover log (2026-12-30)

Production cut over to `callbay_prod` at ~18:31 UTC on 2026-12-30 via
`pg:cutover all --database callbay`. All 58 tables verified before the flip (`db_mode=pg`).

Lessons from the live run:

- The first attempt failed during the fast snapshot on a D1 overload; `pg-cutover all` now rolls the
  gate back to `d1` automatically on any failure, and `d1-snapshot` retries HTTP 429/5xx with backoff.
- Production Hyperdrive `origin_connection_limit` was lowered from 60 to **10** (PS-5 has
  `max_connections = 25`); 60 connections exhausted Postgres slots immediately after the flip.
  Staging was lowered to 10 as well.
- A D1 stall during the gate can fail requests waiting on the control row; keep the gate window short
  and pre-warm/copy from a Cloudflare-hosted runner if that risk matters.
- Production ops scripts, `deploy-voice.sh`, and the signup watcher switched to Postgres via
  `scripts/ops-query.ts` (now the default for remote scripts), and `PRODUCTION_DATABASE_URL` is set
  as a GitHub Actions secret for CI.
- Dashboard (`call4me-dashboard`) now reads `callbay_prod` through Hyperdrive.
- One call caught in the gate was settled failed/unbilled; D1 remains frozen as a rollback copy.

## Connection-limit hardening (post-cutover)

- Raised PlanetScale `max_connections` from 25 to **50** (cluster Parameters; completed).
- Hyperdrive `origin_connection_limit`: production **10**, staging **5**. Measured Hyperdrive
  connections settled at ~9 for prod+staging together, well under the 50 limit.
- Removed `CUTOVER_CONTROL` from production Wrangler configs after the cutover: Workers now use
  Postgres directly and no longer read `settings.db_mode` from D1 per query, so a D1 stall cannot
  affect production requests.
- Ops scripts and the signup watcher use Postgres for remote production/staging by default
  (`scripts/d1-cli.ts`); they no longer read the D1 `db_mode` row. `CALL4ME_DB_MODE=d1` is an explicit
  escape hatch for deliberate work on the frozen D1 copy.
- Worker DB clients close after fetch responses, scheduled cron tasks wait for their tasks and close,
  and a VoiceSession closes its Postgres client at call teardown.
- Dashboard (`call4me-dashboard`) had its D1 binding and fallback removed; it reads Postgres through
  Hyperdrive only.

## What is still on D1 (2026-12-30)

- The frozen production `callbay` database (20,346 calls at the cutover, last write the `db_mode=pg`
  flip; Postgres has since grown past it) and the old staging D1 database. Keep the production copy
  through the burn-in as the pre-cutover snapshot; it is not read or written in normal operation.
- `d1_databases` bindings still declared in `wrangler.jsonc`, `wrangler.voice.jsonc`, and the staging
  Wrangler configs. They are inert while `HYPERDRIVE` is bound and `CUTOVER_CONTROL` is unset, and are
  kept for local dev/typegen and as rollback wiring. Remove them once the burn-in is done and local
  development moves to Postgres.
- Legacy D1 tools: `scripts/d1-snapshot.ts`, `scripts/pg-cutover.ts`, the `migrations/` runner
  (`db:migrate:local` / `db:migrate:remote` only for local/legacy D1), and `CALL4ME_DB_MODE=d1`.
- Workers no longer read `settings.db_mode` per request, so a Worker rollback would require
  re-enabling `CUTOVER_CONTROL` and deploying both site and voice Workers before setting `db_mode=d1`.
  Post-cutover writes on Postgres are not replayed to D1; forward-fix on Postgres instead.
- CI migrations, ops scripts, deploy-voice, the watcher, and the dashboard all target Postgres.
