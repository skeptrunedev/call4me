CREATE TABLE IF NOT EXISTS analytics_events (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  name TEXT NOT NULL,
  surface TEXT,
  props TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS analytics_events_name_time ON analytics_events(name, created_at);
CREATE INDEX IF NOT EXISTS analytics_events_account_time ON analytics_events(account_id, created_at);

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS ga_last_session_id TEXT;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS channel TEXT;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS destination_country TEXT;
