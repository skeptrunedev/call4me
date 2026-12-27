-- Operator enabled only. Each sender has its own Telnyx opt out list (one per profile).
CREATE TABLE sms_inboxes (
  id TEXT PRIMARY KEY,
  number_id TEXT NOT NULL UNIQUE REFERENCES numbers(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL UNIQUE,
  enabled_at INTEGER NOT NULL,
  sending INTEGER NOT NULL DEFAULT 0 CHECK(sending IN (0, 1))
);

-- One client submission and one carrier message can each be stored only once.
CREATE TABLE sms_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE DEFAULT ('txt_' || lower(hex(randomblob(16)))),
  inbox_id TEXT NOT NULL REFERENCES sms_inboxes(id) ON DELETE CASCADE,
  peer TEXT NOT NULL,
  request_id TEXT UNIQUE,
  provider_id TEXT UNIQUE,
  body_sealed TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('received','submitting','queued','sent','delivered','failed','unconfirmed')),
  created_at INTEGER NOT NULL,
  permission TEXT,
  opt_out INTEGER CHECK(opt_out IN (0, 1)),
  CHECK ((status = 'received' AND provider_id IS NOT NULL AND request_id IS NULL) OR
         (status <> 'received' AND request_id IS NOT NULL AND permission IS NOT NULL))
);
CREATE INDEX sms_arrivals ON sms_messages(inbox_id, seq);
CREATE INDEX sms_conversation ON sms_messages(inbox_id, peer, seq);
CREATE INDEX sms_history ON sms_messages(inbox_id, peer, created_at DESC, seq DESC);
CREATE INDEX sms_outbound ON sms_messages(inbox_id, created_at) WHERE request_id IS NOT NULL;

-- Keep the inbox list bounded even for long conversations. Event time, not webhook
-- arrival order, determines both the latest message and the latest STOP or START.
CREATE TABLE sms_threads (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  inbox_id TEXT NOT NULL REFERENCES sms_inboxes(id) ON DELETE CASCADE,
  peer TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  blocked INTEGER NOT NULL,
  preference_at INTEGER NOT NULL,
  UNIQUE(inbox_id, peer)
);
CREATE INDEX sms_recent ON sms_threads(inbox_id, last_at DESC, last_seq DESC);
CREATE TRIGGER sms_thread_message AFTER INSERT ON sms_messages
BEGIN
  INSERT INTO sms_threads(inbox_id, peer, last_seq, last_at, blocked, preference_at)
  VALUES(NEW.inbox_id, NEW.peer, NEW.seq, NEW.created_at, COALESCE(NEW.opt_out, 0),
    CASE WHEN NEW.opt_out IS NULL THEN 0 ELSE NEW.created_at END)
  ON CONFLICT(inbox_id, peer) DO UPDATE SET
    last_seq = CASE WHEN excluded.last_at >= last_at THEN excluded.last_seq ELSE last_seq END,
    last_at = MAX(last_at, excluded.last_at),
    blocked = CASE WHEN (excluded.preference_at, excluded.blocked) > (preference_at, blocked)
                   THEN excluded.blocked ELSE blocked END,
    preference_at = MAX(preference_at, excluded.preference_at);
END;

-- A number can be transferred in place or released and sold again immediately.
-- A new owner must be provisioned afresh, even if the phone number is unchanged.
CREATE TRIGGER sms_number_changed AFTER UPDATE OF status, shared, included, account_id, phone_number ON numbers
WHEN NEW.status <> 'active' OR NEW.shared OR NEW.included OR OLD.account_id <> NEW.account_id OR OLD.phone_number <> NEW.phone_number
BEGIN
  DELETE FROM sms_inboxes WHERE number_id = NEW.id;
END;

-- Reading and sending each require explicit consent for this app and this inbox.
CREATE TABLE sms_mcp_grants (
  inbox_id TEXT NOT NULL REFERENCES sms_inboxes(id) ON DELETE CASCADE,
  consent_id TEXT NOT NULL REFERENCES oauthConsent(id) ON DELETE CASCADE,
  can_send INTEGER NOT NULL CHECK(can_send IN (0, 1)),
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (inbox_id, consent_id)
);
CREATE INDEX sms_mcp_consent ON sms_mcp_grants(consent_id);

-- Do not accept a delayed inbound message from the private interval on resume.
CREATE TRIGGER sms_resume AFTER UPDATE OF zdr ON accounts WHEN OLD.zdr = 1 AND NEW.zdr = 0
BEGIN
  UPDATE sms_inboxes SET enabled_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
    WHERE number_id IN (SELECT id FROM numbers WHERE account_id = NEW.id AND status = 'active');
END;
