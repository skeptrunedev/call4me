-- A call4me OAuth connection alone cannot grant ongoing access to call events.
-- Deleting the connection or account also withdraws its management permission.
CREATE TABLE webhook_mcp_grants (
  consent_id TEXT PRIMARY KEY REFERENCES oauthConsent(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  granted_at INTEGER NOT NULL
);
CREATE INDEX webhook_mcp_account ON webhook_mcp_grants(account_id);
