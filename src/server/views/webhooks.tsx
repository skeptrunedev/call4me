import type { FC } from 'hono/jsx';
import { callEvents, eventNames, MAX_WEBHOOKS, type Webhook } from '../lib/webhook-schema';
import type { WebhookApp } from '../services/webhook-access';
import { Layout } from './layout';

export type WebhookDraft = { id: string; url: string; events: string[] };
const choices = (selected: string[]) => (
  <fieldset class="webhook-events">
    <legend>send a notification when</legend>
    {eventNames.map((event) => (
      <label>
        <input type="checkbox" name="events" value={event} checked={selected.includes(event)} />
        <span>{callEvents[event]}<code>{event}</code></span>
      </label>
    ))}
  </fieldset>
);

const AddWebhook: FC<{ draft?: WebhookDraft }> = ({ draft }) => (
  <form method="post" action="/account/webhooks" class="buy webhook">
    <label for="url">webhook URL</label>
    <input type="url" id="url" name="url" placeholder="https://example.com/calls" maxlength={2048} required value={draft?.url ?? ''} />
    {choices(draft?.events ?? [])}
    <button type="submit" name="action" value="create">add webhook</button>
  </form>
);

export const WebhooksPage: FC<{
  endpoints: (Webhook & { secret: string })[];
  apps: WebhookApp[];
  action?: string;
  changed?: string;
  error?: string;
  draft?: WebhookDraft;
}> = ({ endpoints, apps, action, changed, error, draft }) => (
  <Layout title="call webhooks" page="account" path="/account/webhooks" signedIn analytics={false}>
    <h1>call webhooks</h1>
    <p>choose which events your app receives for incoming and outgoing calls. call4me sends a signed JSON POST to your HTTPS URL for each event you select.</p>
    <p class="small">the request includes the call ID, direction and status. phone numbers, transcripts and answers stay private. <a href="#delivery">see an example</a>.</p>
    {error && <p class="err" role="alert">{error}</p>}
    {action === 'create' && <p class="ok" role="status">webhook added. copy the signing secret into your app, then send a test.</p>}
    {action === 'remove' && <p class="ok" role="status">webhook removed. pending deliveries to that URL have stopped.</p>}
    {endpoints.map(({ id, url, events, secret, last_attempt: last }) => (
      <section class="box webhook" id={id}>
        <h2>{url ? new URL(url).host : id}</h2>
        {url ? <p><code>{url}</code></p> : <p class="err">we can no longer read this URL. remove this webhook and add it again.</p>}
        {changed === id && action === 'update' && <p class="ok" role="status">events saved.</p>}
        <p class="small" role={changed === id && action === 'test' ? 'status' : undefined}>
          {last ? <>
            last delivery • <code>{last.event}</code> • {last.at.slice(0, 19).replace('T', ' ')} UTC •{' '}
            <strong class={last.status && last.status >= 200 && last.status < 300 ? 'ok' : 'err'}>{last.status ? 'HTTP ' + last.status : 'no response'}</strong>
            {last.retry_at && <> • retry scheduled for {last.retry_at.slice(0, 19).replace('T', ' ')} UTC</>}
          </> : 'no deliveries yet.'}
        </p>
        {url && <details>
          <summary>show signing secret</summary>
          <p class="small">keep this secret on your server. to replace it, remove this webhook and add it again.</p>
          <code class="key">{secret}</code>
        </details>}
        {url && <form method="post" action="/account/webhooks">
          <input type="hidden" name="id" value={id} />
          {choices(draft?.id === id ? draft.events : events)}
          <button type="submit" name="action" value="update">save events</button>
        </form>}
        <form method="post" action="/account/webhooks" class="webhook-actions">
          <input type="hidden" name="id" value={id} />
          {url && <button type="submit" class="linkbutton" name="action" value="test">send a test</button>}
          <details>
            <summary>remove webhook</summary>
            <p class="small">stop sending all events to this URL, including retries?</p>
            <button type="submit" name="action" value="remove">yes, remove webhook</button>
          </details>
        </form>
      </section>
    ))}
    {!endpoints.length ? <AddWebhook draft={draft} /> : endpoints.length < MAX_WEBHOOKS && (
      <details open={draft?.id === ''}>
        <summary>add another webhook</summary>
        <AddWebhook draft={draft?.id === '' ? draft : undefined} />
      </details>
    )}
    <h2 id="mcp">MCP access</h2>
    <p>let a connected app list, add, edit, test and remove webhooks for all your calls. the app sees the destination host and delivery status. signing secrets stay private.</p>
    <p class="small">revoking access stops the app from managing webhooks. to stop deliveries, remove the webhook above.</p>
    {apps.length > 0 && <>
      <p class="small">apps choose their own names. check the client ID in your chat before allowing access.</p>
      {apps.map((app) => (
        <form method="post" action="/account/webhooks" class="box webhook">
          <input type="hidden" name="id" value={app.id} />
          <strong>{app.name || 'MCP app'}</strong> · <span class={app.allowed ? 'ok' : 'muted'}>{app.allowed ? 'access allowed' : 'access off'}</span>
          <p class="small">client ID <code>{app.clientId}</code></p>
          <button type="submit" class={app.allowed ? 'linkbutton' : undefined} name="action" value={app.allowed ? 'revoke' : 'allow'}>
            {app.allowed ? 'revoke access' : 'allow webhook access'}
          </button>
        </form>
      ))}
    </>}
    <p class="small">{!apps.length && <>sign in through the <a href="/mcp">MCP server</a> to see your connected apps here. </>}apps using your API key already have access.</p>
    <h2 id="delivery">receiving events</h2>
    <p>return a 2xx response within 5 seconds. deliveries can arrive out of order. we check for pending events every minute and retry failures after 1, 5, 15 and 30 minutes. use <code>id</code> to ignore duplicates.</p>
    <pre class="wrap">{`{
  "id": "evt_634a870002a64ed1a9a70b85bc349174",
  "type": "call.outcome_ready",
  "occurred_at": "2026-12-27T10:00:00.000Z",
  "call_id": "call_abcdefgh23456789",
  "direction": "outbound",
  "status": "completed"
}`}</pre>
    <p>use your API key to fetch <code>GET /api/calls/{'{call_id}'}</code> for details. <code>call.question</code> includes a <code>question_id</code>. check that the question is still open before answering. a test sends only <code>id</code>, <code>type</code> (<code>webhook.test</code>) and <code>occurred_at</code> once.</p>
    <p>check that <code>Call4me-Timestamp</code> is within five minutes of your clock (Unix seconds). join that header, a period and the raw request body. sign those bytes with HMAC SHA256 using the signing secret as text. compare the lowercase hex digest to <code>Call4me-Signature</code> in constant time.</p>
    <p class="small"><a href="https://github.com/skeptrunedev/call4me#call-webhooks">verification example</a> · <a href="/openapi.json">REST API</a> · <a href="/account">my account</a></p>
  </Layout>
);
