import { now } from '../lib/ids';
import { mcpConnections } from './mcp-connections';
import { TextError } from './texts';

export type TextApp = { id: string; clientId: string; name: string | null; can_send: number | null };

/** A grant applies to exactly one consent and one assignment. Never inherit
 * access from calls, webhook management or a prior owner of this number. */
export function textAccess(db: D1Database, accountId: string, origin: string, inboxId: string) {
  const { connected, params } = mcpConnections(accountId, origin);
  const owned = `EXISTS (SELECT 1 FROM sms_inboxes i JOIN numbers n ON n.id = i.number_id
    WHERE i.id = ?4 AND n.account_id = ?1)`;
  const permission = '(SELECT can_send FROM sms_mcp_grants WHERE consent_id = c.id AND inbox_id = ?4)';
  return {
    async apps() {
      const rows = await db.prepare(`SELECT c.id, c."clientId", app.name, ${permission} AS can_send
        ${connected} AND ${owned} ORDER BY c."updatedAt" DESC`).bind(...params, inboxId).all<TextApp>();
      return rows.results;
    },

    async set(consentId: string, mode: 'read' | 'send' | 'revoke') {
      const result = mode === 'revoke'
        ? await db.prepare(`DELETE FROM sms_mcp_grants WHERE inbox_id = ? AND consent_id = ?
            AND inbox_id IN (SELECT i.id FROM sms_inboxes i JOIN numbers n ON n.id = i.number_id WHERE n.account_id = ?)`)
          .bind(inboxId, consentId, accountId).run()
        : await db.prepare(`INSERT INTO sms_mcp_grants(inbox_id, consent_id, can_send, granted_at)
            SELECT ?4, c.id, ?6, ?7 ${connected} AND ${owned} AND c.id = ?5 AND a.zdr = 0
            AND EXISTS (SELECT 1 FROM sms_inboxes WHERE id = ?4 AND sending >= ?6)
            ON CONFLICT(inbox_id, consent_id) DO UPDATE SET can_send = excluded.can_send, granted_at = excluded.granted_at`)
          .bind(...params, inboxId, consentId, Number(mode === 'send'), now()).run();
      if (!result.meta.changes) throw new TextError('that app or inbox is unavailable.', 404);
    },

    async require(clientId: string, send: boolean) {
      const allowed = await db.prepare(`SELECT 1 ${connected} AND ${owned} AND c."clientId" = ?5 AND ${permission} >= ?6`)
        .bind(...params, inboxId, clientId, Number(send)).first();
      if (!allowed) throw new TextError(`Ask the user to allow client ID ${clientId} to ${send ? 'read and send' : 'read'} texts at ${origin}/account/texts?inbox=${encodeURIComponent(inboxId)}#mcp.`, 403);
    },
  };
}
