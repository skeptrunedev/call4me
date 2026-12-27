-- No subscription by default. URLs can contain credentials in their path or query.
CREATE TABLE call_webhooks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  url_sealed TEXT NOT NULL,
  url_hash TEXT NOT NULL,
  events TEXT NOT NULL CHECK (json_valid(events)),
  created_at INTEGER NOT NULL,
  tested_at INTEGER,
  last_attempt_at INTEGER,
  last_event TEXT,
  last_status INTEGER,
  retry_at INTEGER,
  UNIQUE (account_id, url_hash)
);

-- A small outbox, one row per subscribed endpoint. Never copy call content here.
-- The event id and snapshot stay the same across attempts. next_at also leases
-- work to a sender, so a crashed Worker cannot strand it.
CREATE TABLE call_webhook_deliveries (
  id TEXT PRIMARY KEY DEFAULT ('evt_' || lower(hex(randomblob(16)))),
  webhook_id TEXT NOT NULL REFERENCES call_webhooks(id) ON DELETE CASCADE,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  direction TEXT NOT NULL,
  status TEXT NOT NULL,
  question_id TEXT,
  occurred_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  next_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX call_webhook_due ON call_webhook_deliveries(next_at);
CREATE INDEX call_webhook_call ON call_webhook_deliveries(call_id);
CREATE INDEX call_webhook_subscription ON call_webhook_deliveries(webhook_id);

-- Capture the committed transition in either Worker, including failures before
-- dialing and calls settled without a carrier hangup. No scan of past calls.
CREATE TRIGGER call_webhook_created AFTER INSERT ON calls
BEGIN
  INSERT INTO call_webhook_deliveries (webhook_id, call_id, event, direction, status, occurred_at)
  SELECT w.id, NEW.id, e.value, NEW.direction, NEW.status, NEW.created_at
  FROM call_webhooks w, json_each(w.events) e
  WHERE w.account_id = NEW.account_id AND e.value = 'call.created';
END;

CREATE TRIGGER call_webhook_status AFTER UPDATE OF status ON calls
WHEN OLD.status <> NEW.status
BEGIN
  INSERT INTO call_webhook_deliveries (webhook_id, call_id, event, direction, status)
  SELECT w.id, NEW.id, e.value, NEW.direction, NEW.status
  FROM call_webhooks w, json_each(w.events) e
  WHERE w.account_id = NEW.account_id
    AND e.value = 'call.' || iif(NEW.status = 'in_progress', 'answered', NEW.status);
END;

CREATE TRIGGER call_webhook_outcome AFTER UPDATE OF outcome ON calls
WHEN OLD.outcome IS NULL AND NEW.outcome IS NOT NULL
BEGIN
  INSERT INTO call_webhook_deliveries (webhook_id, call_id, event, direction, status)
  SELECT w.id, NEW.id, e.value, NEW.direction, NEW.status
  FROM call_webhooks w, json_each(w.events) e
  WHERE w.account_id = NEW.account_id AND e.value = 'call.outcome_ready';
END;

CREATE TRIGGER call_webhook_question AFTER INSERT ON call_questions
BEGIN
  INSERT INTO call_webhook_deliveries (webhook_id, call_id, event, direction, status, question_id, occurred_at)
  SELECT w.id, c.id, e.value, c.direction, c.status, NEW.id, NEW.asked_at
  FROM calls c JOIN call_webhooks w ON w.account_id = c.account_id, json_each(w.events) e
  WHERE c.id = NEW.call_id AND e.value = 'call.question';
END;

-- Turning an event off cancels pending attempts, even if turned on again later.
CREATE TRIGGER call_webhook_unsubscribed AFTER UPDATE OF events ON call_webhooks
BEGIN
  DELETE FROM call_webhook_deliveries
  WHERE webhook_id = NEW.id AND event NOT IN (SELECT value FROM json_each(NEW.events));
END;

CREATE TRIGGER call_webhook_forgotten AFTER UPDATE OF account_id, delete_requested_at, purged_at ON calls
WHEN OLD.account_id <> NEW.account_id OR NEW.delete_requested_at IS NOT NULL OR NEW.purged_at IS NOT NULL
BEGIN
  DELETE FROM call_webhook_deliveries WHERE call_id = NEW.id;
END;
