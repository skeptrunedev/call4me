/**
 * First-party product analytics. Every event is one row in analytics_events, so the funnel,
 * feature usage, MCP/API activity, email engagement and call quality survive ad blockers, live
 * outside GA, and can be joined to accounts and calls in the dashboard. Never throws: analytics
 * must not fail a payment webhook, a call, or a page.
 */
import { newId, now } from '../lib/ids';

export type EventValue = string | number | boolean | null | undefined;
export type EventProps = Record<string, EventValue>;

export interface AnalyticsEventInput {
  accountId?: string | null;
  name: string;
  surface?: string | null;
  props?: EventProps;
  at?: number;
}

/** Only flat, bounded values: no objects, no long strings (no transcripts, emails or numbers). */
export function cleanEventProps(props: EventProps | undefined): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [rawKey, value] of Object.entries(props ?? {})) {
    if (value === undefined) continue;
    const key = rawKey.slice(0, 40);
    if (value === null || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else out[key] = String(value).replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  return out;
}

export async function recordEvent(env: Pick<Env, 'DB'>, e: AnalyticsEventInput): Promise<void> {
  try {
    const props = cleanEventProps(e.props);
    await env.DB.prepare(`INSERT INTO analytics_events (id, account_id, name, surface, props, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(newId(), e.accountId ?? null, e.name.slice(0, 80), e.surface?.slice(0, 40) ?? null, Object.keys(props).length ? JSON.stringify(props) : null, e.at ?? now())
      .run();
  } catch (err) {
    console.error('analytics event failed', e.name, String(err));
  }
}

/** Record an event without making the request wait on it. */
export function recordEventLater(ctx: Pick<ExecutionContext, 'waitUntil'> | undefined, env: Pick<Env, 'DB'>, e: AnalyticsEventInput): void {
  const p = recordEvent(env, e).catch(() => undefined);
  if (ctx) ctx.waitUntil(p);
}

/** Channel for a call placed from an intake surface, used when the caller did not name one. */
export function channelOfSurface(surface: string): string {
  return surface === 'agents' ? 'mcp' : surface === 'chatgpt' ? 'mcp_chatgpt' : surface === 'claude' ? 'mcp_claude' : surface;
}
