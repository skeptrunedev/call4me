import type { FC } from 'hono/jsx';
import type { CallView } from '../services/call-ops';
import type { CallFormDraft } from '../lib/call-form';
import { dollars, type Account } from '../services/accounts';
import type { NumberView } from '../services/numbers';
import { CallForm, type CallFormCategory } from './call-form';
import { Layout } from './layout';

/**
 * Instinct has no custom MCP connector on most accounts. It does sign in to a website with a
 * Vault login in its own cloud browser, so this is call4me's explicit page for it. The same call
 * form is on /account, which is the page Instinct can use after signing in at /login.
 */
export const InstinctLoginPage: FC<{ error?: string; username?: string }> = ({ error, username }) => (
  <Layout title="call4me for Instinct" page="instinct" noindex signedIn>
    <h1>call4me for Instinct</h1>
    <p>sign in with your call4me account email and password.</p>
    {error && <p class="err">{error}</p>}
    <form method="post" action="/instinct/login">
      <label for="instinct-username">email</label>
      <input id="instinct-username" name="username" type="email" autocomplete="username" autocapitalize="none" value={username ?? ''} required />{' '}
      <label for="instinct-password">password</label>
      <input id="instinct-password" name="password" type="password" autocomplete="current-password" required />{' '}
      <button type="submit">sign in</button>
    </form>
    <p class="small muted">
      your sign-in details are on <a href="/account">your call4me account page</a>.
    </p>
  </Layout>
);

export const InstinctHomePage: FC<{
  account: Account;
  balanceCents: number;
  pricePerMinuteCents: number;
  numbers: NumberView[];
  calls: CallView[];
  categories: CallFormCategory[];
  error?: string;
  draft?: CallFormDraft;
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
    <CallForm categories={categories} action="/instinct/calls" draft={draft} error={error} />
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
