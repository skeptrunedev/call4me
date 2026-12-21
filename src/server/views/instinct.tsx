import type { FC } from 'hono/jsx';
import type { CallView } from '../services/call-ops';
import { dollars, type Account } from '../services/accounts';
import type { NumberView } from '../services/numbers';
import { Layout } from './layout';

export interface InstinctCategory {
  slug: string;
  name: string;
  examples: string;
}

export interface InstinctCallDraft {
  to?: string;
  business?: string;
  goal?: string;
  category?: string;
  details?: string;
  facts?: string;
  flexibility?: string;
}

/**
 * Instinct has no custom MCP connector on its Vault-only accounts. It can sign in to a website with
 * a Vault login and use the page in its own cloud browser, so this is the page its browser signs
 * in to: the Vault username is the call4me account email and the Vault password is the call4me API
 * key. Nothing on this page reveals the key, and calls still use the normal call4me caller.
 */
export const InstinctLoginPage: FC<{ error?: string; username?: string }> = ({ error, username }) => (
  <Layout title="call4me for Instinct" page="instinct" noindex signedIn>
    <h1>call4me for Instinct</h1>
    <p>
      sign in with your call4me account email as the username and your call4me API key as the password. In Instinct, save that as a Vault login named
      call4me for website <code>call4.me</code> on the agent's computer, then ask Instinct to open this page and use it.
    </p>
    {error && <p class="err">{error}</p>}
    <form method="post" action="/instinct/login">
      <label for="instinct-username">username</label>
      <input id="instinct-username" name="username" type="text" autocomplete="username" autocapitalize="none" value={username ?? ''} required />{' '}
      <label for="instinct-password">password</label>
      <input id="instinct-password" name="password" type="password" autocomplete="current-password" required />{' '}
      <button type="submit">sign in</button>
    </form>
    <p class="small muted">
      your API key is on <a href="/account">your call4me account page</a>. if you normally sign in with Google, X or an email link, open your account page
      there and copy the key from the agent section.
    </p>
  </Layout>
);

export const InstinctHomePage: FC<{
  account: Account;
  balanceCents: number;
  pricePerMinuteCents: number;
  numbers: NumberView[];
  calls: CallView[];
  categories: InstinctCategory[];
  error?: string;
  draft?: InstinctCallDraft;
}> = ({ account, balanceCents, pricePerMinuteCents, numbers, calls, categories, error, draft }) => (
  <Layout title="call4me for Instinct" page="instinct" noindex signedIn>
    <h1>call4me for Instinct</h1>
    <p>
      signed in as <b>{account.email}</b>. balance <b>{dollars(balanceCents)}</b> / {dollars(pricePerMinuteCents)} per minute from pickup.
    </p>
    {numbers.length > 0 && (
      <p class="small">
        call4me calls from: {numbers.map((n) => `${n.number} (${n.country_name})`).join(', ')}. Save it as a contact named call4me so call screening doesn't
        block it.
      </p>
    )}
    <h2>place a call</h2>
    {error && <p class="err">{error}</p>}
    <form method="post" action="/instinct/calls">
      <label for="instinct-to">business phone number</label>
      <input id="instinct-to" name="to" type="tel" placeholder="+1 415 555 0123" value={draft?.to ?? ''} required />
      <label for="instinct-business">business name</label>
      <input id="instinct-business" name="business" type="text" placeholder="Nopa" value={draft?.business ?? ''} required />
      <label for="instinct-goal">what the call should do</label>
      <textarea id="instinct-goal" name="goal" rows={3} placeholder="Ask whether they have a table for 4 tomorrow around 7pm under Khami." required>
        {draft?.goal ?? ''}
      </textarea>
      <label for="instinct-category">kind of call</label>
      <select id="instinct-category" name="category" required>
        {categories.map((cat) => (
          <option value={cat.slug} selected={draft?.category === cat.slug}>
            {cat.slug} — {cat.name}
          </option>
        ))}
      </select>
      <label for="instinct-details">details (optional)</label>
      <textarea id="instinct-details" name="details" rows={4} placeholder={'one key: value per line, or JSON, e.g.\nparty_size: 4\ndate: 2026-12-22'}>{draft?.details ?? ''}</textarea>
      <p class="small muted">the kind of call decides which details it needs. ask for what's missing when call4me says "Not calling yet".</p>
      <label for="instinct-facts">other facts the caller may share (optional)</label>
      <textarea id="instinct-facts" name="facts" rows={2} placeholder="anything else it should know or say">
        {draft?.facts ?? ''}
      </textarea>
      <label for="instinct-flexibility">what the caller may accept without asking (optional)</label>
      <textarea id="instinct-flexibility" name="flexibility" rows={2} placeholder="any time 6:30-8pm, a different day this week is fine">
        {draft?.flexibility ?? ''}
      </textarea>
      <button type="submit">place call</button>
    </form>
    <h2>recent calls</h2>
    {calls.length === 0 ? (
      <p class="muted">no calls yet.</p>
    ) : (
      <ul>
        {calls.map((call) => (
          <li>
            <a href={`/instinct/calls/${call.id}`}>
              {call.business || 'call'} — {call.status.replace('_', ' ')} — {call.created_at.slice(0, 16).replace('T', ' ')} UTC
            </a>
          </li>
        ))}
      </ul>
    )}
    <form method="post" action="/instinct/logout" class="inline">
      <button type="submit" class="linkbutton">
        sign out
      </button>
    </form>
  </Layout>
);

export const InstinctCallPage: FC<{ call: CallView; error?: string }> = ({ call, error }) => (
  <Layout title={`${call.business || 'call'} — call4me for Instinct`} page="instinct" path="/instinct" noindex signedIn>
    <h1>
      {call.business || 'call'} <span class="small muted">{call.number}</span>
    </h1>
    <p>
      <span class={`st st-${call.status}`}>{call.status.replace('_', ' ')}</span> / {call.talk_minutes} min / {call.cost}
    </p>
    <p>
      <b>goal:</b> {call.goal || (call.content_deleted ? 'deleted (zero data retention)' : '')}
    </p>
    {error && <p class="err">{error}</p>}
    {call.outcome && (
      <div class="box">
        <b>{call.outcome.result.replace(/_/g, ' ')}:</b> {call.outcome.summary}
        {call.outcome.details && <pre class="wrap">{JSON.stringify(call.outcome.details, null, 2)}</pre>}
      </div>
    )}
    {call.error && <p class="err">{call.error}</p>}
    {call.open_questions.length > 0 && (
      <>
        <h2>the caller needs an answer</h2>
        {call.open_questions.map((q) => (
          <form method="post" action={`/instinct/calls/${call.id}/answer`}>
            <p>
              <b>{q.question}</b>
            </p>
            <input type="hidden" name="question_id" value={q.id} />
            <input name="answer" type="text" placeholder="your answer" required /> <button type="submit">answer</button>
          </form>
        ))}
      </>
    )}
    {call.answered_questions.length > 0 && (
      <>
        <h2>questions asked mid-call</h2>
        {call.answered_questions.map((q) => (
          <p class="q">
            {q.question} → <b>{q.answer}</b>
          </p>
        ))}
      </>
    )}
    {!call.finished && (
      <form method="post" action={`/instinct/calls/${call.id}/hang-up`} class="inline">
        <button type="submit" class="linkbutton">
          hang up
        </button>
      </form>
    )}
    <h2>transcript</h2>
    <div class="transcript">
      {call.transcript.length === 0 ? (
        <p class="muted">{call.content_deleted ? 'deleted.' : 'nothing yet.'}</p>
      ) : (
        call.transcript.map((line) => {
          const i = line.indexOf(': ');
          return (
            <p>
              <span class="who">{line.slice(0, i)}</span>
              {line.slice(i + 2)}
            </p>
          );
        })
      )}
    </div>
    {!call.finished && (
      <p class="small muted">
        in progress. <a href={`/instinct/calls/${call.id}`}>refresh</a>
        <script>{`setTimeout(function () { location.reload(); }, 5000);`}</script>
      </p>
    )}
    <p>
      <a href="/instinct">back to call4me for Instinct</a>
    </p>
  </Layout>
);
