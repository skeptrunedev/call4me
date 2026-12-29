import type { FC } from 'hono/jsx';
import { newToken } from '../lib/ids';
import { formatPhone } from '../lib/phone';
import { OWN_TEXTS_PATH, TEXT_LIMIT } from '../lib/text-schema';
import { textable, type TextDraft, type TextPage } from '../services/texts';
import type { TextApp } from '../services/text-access';
import { Layout } from './layout';

const labels = {
  received: 'received', submitting: 'sending', queued: 'queued', sent: 'sent', delivered: 'delivered',
  failed: 'delivery failed', unconfirmed: 'delivery unknown',
};
const when = (at: number) => {
  const iso = new Date(at).toISOString();
  return <time datetime={iso}>{iso.slice(0, 16).replace('T', ' ')} UTC</time>;
};

/** ownPhone: the owner's verified phone while it is opted in to call4me texts, the one number a line may text first. */
export const TextsPage: FC<TextPage & { apps: TextApp[]; ownPhone: string | null; earlier: boolean; error?: string; draft?: TextDraft }> = ({
  apps, inboxes, inbox, thread, ownPhone, recent, history, older, earlier, error, draft,
}) => {
  const list = `/account/texts?inbox=${inbox?.id}`;
  const current = thread ? list + '&thread=' + thread.id : list;
  const cannotSend = !inbox?.sending ? 'this number can only receive texts.'
    : thread?.blocked ? 'this recipient opted out. they can text START to allow replies.'
    : thread && !textable(thread.peer) ? 'replies are only available for US phone numbers.'
    : thread && !thread.replied && thread.peer !== ownPhone ? 'texts are replies only. you can text this number again once it texts yours.' : null;
  const to = thread?.peer ?? ownPhone;
  const compose = <form method="post" action={current + '#compose'} id="compose">
    <input type="hidden" name="nonce" value={newToken()} />
    {error && <p role="alert" class="err">{error}</p>}
    <input type="hidden" name="to" value={to ?? ''} />
    {!thread && to && <p class="small">to your phone · {formatPhone(to)}</p>}
    <label for="text">{thread ? 'reply' : 'message'}</label>
    <textarea id="text" name="text" rows={3} maxlength={TEXT_LIMIT} required placeholder={`up to ${TEXT_LIMIT} characters`}>{draft?.text}</textarea>
    <button type="submit">send text</button>
  </form>;

  return <Layout title="texts" page="account" path="/account/texts" signedIn analytics={false} scripts={false} noindex>
    <section class="texts">
      <p class="small"><a href="/account">my account</a>{thread && <> / <a href={list}>all texts</a></>}</p>
      <h1>{thread ? formatPhone(thread.peer) : 'texts'}</h1>
      {!inbox ? <p>texting is available on selected US numbers. you have no active text inbox.</p> : <>
        <div class="text-tools">
          <div>your number · <strong>{formatPhone(inbox.phone_number)}</strong></div>
          {/* A link to the current fragment would just scroll, without fetching new texts. */}
          <a href={current}>{earlier ? 'see latest' : 'refresh'}</a>
        </div>
        {!thread && inboxes.length > 1 && <p class="small">switch to {inboxes.filter((i) => i.id !== inbox.id).map((i) =>
          <a href={`/account/texts?inbox=${i.id}`}>{formatPhone(i.phone_number)} </a>)}</p>}
        {!thread && !cannotSend && <p class="small">texts are replies only: open a conversation to reply to someone who texted this number. {ownPhone
          ? 'you can also text your own phone.'
          : <>to get texts on your own phone, <a href={OWN_TEXTS_PATH}>opt in here</a>.</>}</p>}
        {!thread && !cannotSend && ownPhone && <details class="new-text" open={!!error || !recent.length}>
          <summary>text my phone</summary>
          {compose}
        </details>}
        {older && thread && <p class="small"><a href={current + '&before=' + older}>older messages</a> · <a href="#latest">jump to bottom</a></p>}
        {thread ? <>
          <ul class="text-history">
            {history.map((m) => <li class={m.status === 'received' ? 'incoming' : 'outgoing'}>
              <div dir="auto">{m.body ?? 'message unavailable'}</div>
              <span class="small">{when(m.created_at)} · <span class={m.status === 'failed' ? 'err' : undefined}>{labels[m.status]}</span></span>
              {m.status === 'unconfirmed' && <div class="small">this may have reached the recipient. check before sending again.</div>}
            </li>)}
          </ul>
          <div id="latest" />
          {!earlier && !cannotSend && compose}
          {earlier && <a href={current + '#latest'}>back to latest messages</a>}
        </> : <>
          <h2>conversations</h2>
          {!recent.length && <p class="muted">texts to this number will appear here.</p>}
          <ul class="text-list">
            {recent.map((m) => <li>
              <a href={list + '&thread=' + m.id + '#latest'}>
                <strong>{formatPhone(m.peer)}</strong>
                <span class="small">{when(m.created_at)}</span>
                <span class="preview">{m.status !== 'received' && 'you · '}{m.body ?? 'message unavailable'}</span>
              </a>
            </li>)}
          </ul>
          {older && <a href={list + '&before=' + older}>older conversations</a>}
        </>}
        {cannotSend && <p class="small">{cannotSend}</p>}
        <p class="small">SMS only. refresh to see new texts. your messages stay in this inbox until the number is released, shared, transferred or texting is removed. zero data retention pauses texting. <a href="/terms#texts">texting terms</a></p>
        {!thread && <section id="mcp">
          <h2>MCP access</h2>
          <p class="small">choose which apps can read every text on this number, including private information, or send texts for you. check the client ID before allowing access. your account API key has full access.</p>
          {!apps.length && <a href="/mcp">connect an app</a>}
          {apps.map((app) => <form method="post" action={list}>
            <input type="hidden" name="id" value={app.id} />
            <strong>{app.name || 'MCP app'}</strong> · {app.can_send === null ? 'access off' : app.can_send ? 'read and send' : 'read only'}
            <p class="small">client ID <code>{app.clientId}</code></p>
            <div class="webhook-actions">
              {app.can_send !== 0 && <button name="action" value="read">allow reading only</button>}
              {!!inbox.sending && app.can_send !== 1 && <button name="action" value="send">allow reading and sending</button>}
              {app.can_send !== null && <button class="linkbutton" name="action" value="revoke">revoke access</button>}
            </div>
          </form>)}
        </section>}
      </>}
    </section>
  </Layout>;
};
