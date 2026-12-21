import type { FC } from 'hono/jsx';
import type { CallView } from '../services/call-ops';
import type { CallFormDraft } from '../lib/call-form';
import { dollars, type Account } from '../services/accounts';
import type { NumberView } from '../services/numbers';
import { CallForm, type CallFormCategory } from './call-form';
import { Layout } from './layout';
import { INSTINCT_TEMPLATE_SHEET } from '../lib/pages';

const BridgeInstructions: FC = () => (
  <div class="box">
    <b>the tested way to place calls from Instinct: the call4me Google Sheet bridge.</b>
    <ol>
      <li>
        Sign in to call4me and copy your API key from <a href="/account">your account page</a>.
      </li>
      <li>
        Open the <a href={INSTINCT_TEMPLATE_SHEET}>call4me for Instinct template sheet</a> and make a copy in your Google Drive. The copy includes the bound Apps Script; your
        API key is not copied, so set it yourself.
      </li>
      <li>
        In your copy, open the <b>call4me</b> menu and choose <b>Set API key</b>, paste the key, and approve Google access. It saves the key in Script Properties and starts a
        one-minute trigger.
      </li>
      <li>
        Add a row below the headers in your copy (use Google Sheets on your phone or desktop):{' '}
        <code>new | business | phone | goal | general | questions: what to ask | | | |</code>. The script places the call through call4me and writes the call_id,
        outcome and transcript back to the row. Ask Instinct to read the row later and summarize the result.
      </li>
    </ol>
    <p class="small muted">
      Instinct's assistant can read and edit Google Sheets, but it has a hard limit on initiating calls: once it learns a sheet row starts a call it may refuse to add
      the row, and plain text like "use call4me and call 2487614355" will not place a call by itself. Add the row yourself for reliable calls. Instinct can read the
      completed row and report the outcome. It would not submit a call form, open a call link, or connect a custom MCP server on our test account. See the{' '}
      <a href="/blog/instinct-ai-phone-calls">Instinct phone calls guide</a> for the full test notes and limits.
    </p>
  </div>
);

/**
 * Instinct has no custom MCP connector on most accounts. It can write to Google Sheets and read
 * back the call result; a copyable Apps Script bridge places the call. Instinct can also sign in
 * to a website with a Vault login in its own cloud browser to read /account, but it will not
 * submit the live call form there. This page's sign-in and form are for manual use.
 */
export const InstinctLoginPage: FC<{ error?: string; username?: string }> = ({ error, username }) => (
  <Layout title="call4me for Instinct" page="instinct" noindex signedIn>
    <h1>call4me for Instinct</h1>
    <BridgeInstructions />
    <h2>sign in for the manual call form</h2>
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
    <BridgeInstructions />
    <h2>place a call manually</h2>
    <p class="small muted">this form is for use in your own browser; on our test account Instinct would read the page but not submit it.</p>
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

export const InstinctCallLinkPage: FC<{ url: string; business: string; to: string; goal: string; category: string; details?: string; expiresAt: string }> = ({
  url,
  business,
  to,
  goal,
  category,
  details,
  expiresAt,
}) => (
  <Layout title="approved call request" page="instinct" noindex signedIn>
    <h1>approved call request</h1>
    <p>
      <b>{business}</b> at <b>{to}</b>
    </p>
    <p>
      <b>goal:</b> {goal}
    </p>
    <p class="small">
      kind of call: {category}
      {details ? ` / details: ${details}` : ''} / link expires {expiresAt}
    </p>
    <p>
      <a href={url}>place this approved call</a>
    </p>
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
