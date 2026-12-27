import { mcpResource, siteResource } from '../lib/auth-options';
import { now } from '../lib/ids';
import { WebhookError } from './call-webhooks';

export interface WebhookApp {
  id: string;
  clientId: string;
  name: string | null;
  allowed: number;
}

/** Only connections to the general MCP server (including /api/calls) can manage webhooks.
 * A client may have the same name as another one, so identify each by its actual consent. */
export function webhookAccess(db: D1Database, accountId: string, origin: string) {
  const connected = `FROM accounts a
    JOIN oauthConsent c ON c.userId = a.user_id
    JOIN oauthClient app ON app.clientId = c.clientId
    WHERE a.id = ?1 AND COALESCE(app.disabled, 0) = 0
      AND (c.resources IS NULL OR EXISTS (SELECT 1 FROM json_each(c.resources) WHERE value IN (?2, ?3)))`;
  const params = [accountId, mcpResource(origin), siteResource(origin)];
  const allowed = 'EXISTS (SELECT 1 FROM webhook_mcp_grants g WHERE g.consent_id = c.id AND g.account_id = a.id)';
  return {
    async apps() {
      const rows = await db.prepare(`SELECT c.id, c.clientId, app.name, ${allowed} AS allowed ${connected} ORDER BY c.updatedAt DESC`)
        .bind(...params).all<WebhookApp>();
      return rows.results;
    },

    async set(consentId: string, allow: boolean) {
      const result = allow
        ? await db.prepare(`INSERT INTO webhook_mcp_grants (consent_id, account_id, granted_at)
            SELECT c.id, a.id, ?5 ${connected} AND c.id = ?4
            ON CONFLICT(consent_id) DO UPDATE SET granted_at = excluded.granted_at`)
          .bind(...params, consentId, now()).run()
        : await db.prepare('DELETE FROM webhook_mcp_grants WHERE account_id = ? AND consent_id = ?').bind(accountId, consentId).run();
      if (!result.meta.changes) throw new WebhookError('that app connection is no longer available.', 404);
    },

    // Checked on each webhook tool call, never cached on a token or during tool discovery.
    async require(clientId: string) {
      const grant = await db.prepare(`SELECT 1 ${connected} AND c.clientId = ?4 AND ${allowed}`).bind(...params, clientId).first();
      if (!grant) {
        throw new WebhookError(`This app needs permission to manage webhooks. Ask the user to allow the app with client ID ${clientId} at ${origin}/account/webhooks#mcp and then try again.`);
      }
    },
  };
}
