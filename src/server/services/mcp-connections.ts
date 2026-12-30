import { mcpResource, siteResource } from '../lib/auth-options';

/** Only general MCP or site connections can get additional permissions.
 * Use the actual OAuth consent, since apps can choose the same display name. */
export function mcpConnections(accountId: string, origin: string) {
  // Better Auth's Postgres tables and columns use quoted camelCase names; unquoted identifiers fold
  // to lowercase and fail with relation/column does not exist.
  const connected = `FROM accounts a
    JOIN "oauthConsent" c ON c."userId" = a.user_id
    JOIN "oauthClient" app ON app."clientId" = c."clientId"
    WHERE a.id = ?1 AND NOT COALESCE(app.disabled, FALSE)
      AND (c.resources IS NULL OR EXISTS (SELECT 1 FROM json_each(c.resources) WHERE value IN (?2, ?3)))`;
  const params = [accountId, mcpResource(origin), siteResource(origin)];
  return { connected, params };
}
