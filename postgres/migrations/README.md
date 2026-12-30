# Postgres migrations

Add new schema changes here as numbered SQL files (`0001_....sql`). `npm run db:migrate:pg -- --migrate`
applies pending files in order inside a transaction and records them in `pg_migrations`. The initial
schema lives in `../schema.sql` and is applied with `--schema` on a fresh database.
