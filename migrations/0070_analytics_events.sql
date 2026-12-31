-- First-party product analytics events (survives ad blockers and agent/webhook activity) and the
-- dimensions needed for surface, session, call quality and destination economics reporting.
CREATE TABLE analytics_events (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  name TEXT NOT NULL,
  surface TEXT,
  props TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX analytics_events_name_time ON analytics_events(name, created_at);
CREATE INDEX analytics_events_account_time ON analytics_events(account_id, created_at);

ALTER TABLE accounts ADD COLUMN ga_last_session_id TEXT;
ALTER TABLE calls ADD COLUMN channel TEXT;
ALTER TABLE calls ADD COLUMN destination_country TEXT;
