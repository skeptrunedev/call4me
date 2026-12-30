-- The thread upsert in sms_thread_message_fn named its columns bare inside ON CONFLICT DO UPDATE,
-- which SQLite reads as the existing row and Postgres refuses as ambiguous with EXCLUDED. Every
-- second message in a thread failed with 'column reference "last_at" is ambiguous', so inbound
-- texts (webhooks/telnyx/messages) and sends failed after the Dec 30, 2026 cutover.
CREATE OR REPLACE FUNCTION sms_thread_message_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO sms_threads AS t (inbox_id, peer, last_seq, last_at, blocked, preference_at)
  VALUES(NEW.inbox_id, NEW.peer, NEW.seq, NEW.created_at, COALESCE(NEW.opt_out, 0),
    CASE WHEN NEW.opt_out IS NULL THEN 0 ELSE NEW.created_at END)
  ON CONFLICT (inbox_id, peer) DO UPDATE SET
    last_seq = CASE WHEN excluded.last_at >= t.last_at THEN excluded.last_seq ELSE t.last_seq END,
    last_at = GREATEST(t.last_at, excluded.last_at),
    blocked = CASE WHEN (excluded.preference_at, excluded.blocked) > (t.preference_at, t.blocked)
                   THEN excluded.blocked ELSE t.blocked END,
    preference_at = GREATEST(t.preference_at, excluded.preference_at);
  RETURN NEW;
END $$;
