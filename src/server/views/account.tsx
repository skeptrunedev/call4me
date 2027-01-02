import type { Inbox } from '../services/texts';
import type { FC } from 'hono/jsx';
import type { z } from 'zod';
import { mcpUrl } from '../lib/prompts';
import { CHATGPT_PLUGIN_URL, PAGES, SITE } from '../lib/pages';
import { APP_ID, appLd, ref } from '../lib/entity';
import type { recordingOutput } from '../lib/recording-schema';
import type { callView, UsageView } from '../services/call-ops';
import { dollars, type Account } from '../services/accounts';
import type { CountryOffer, NumberView, OwnNumberView, PendingNumberView } from '../services/numbers';
import { FREE_NUMBER_SWAP_DAYS, IDLE_FREE_NUMBER_DAYS } from '../lib/number-schema';
import { heldPrices } from '../lib/rates';
import { PROFILE_FIELDS, type Profile, type ProfileKey } from '../services/intake';
import { DEFAULT_VOICE, VOICE_ACCENTS, VOICES } from '../voice/voices';
import { MIN_TOPUP_CENTS, type Reload } from '../services/topups';
import { autoTopupOn, checkoutOffer, DEFAULT_TERMS, termsText, type AutoTopup } from '../services/auto-topups';
import { CopyBlock, Layout } from './layout';
import { CallOnboarding } from './onboarding';
import type { CallFormDraft } from '../lib/call-form';
import { CallForm, type CallFormCategory } from './call-form';

/** "; calls $0.25/min landlines, $0.55/min mobiles": what calls from a number in `country` to it cost, where that isn't the standard price. */
const callsThere = (country: string) => {
  const p = heldPrices(country);
  return !p ? '' : p.landline < p.mobile ? `; calls ${dollars(p.landline)}/min landlines, ${dollars(p.mobile)}/min mobiles` : `; calls ${dollars(p.mobile)}/min`;
};

type CallView = ReturnType<typeof callView>;
type Recording = z.infer<typeof recordingOutput>['recordings'][number];

/** A call's recordings as its page shows them: none while it is live, then the carrier's, or a failed lookup. */
export type CallRecordings = { state: 'live' } | { state: 'ready'; recordings: Recording[] } | { state: 'failed' };

export const LoginPage: FC<{ next: string; error?: string; email?: string; sent?: boolean; providers: { google: boolean; x: boolean }; agentPrompt?: string }> = ({
  next,
  error,
  email,
  sent,
  providers,
  agentPrompt,
}) => (
  <Layout title="sign up or sign in" page="login">
    <h1>sign up or sign in</h1>
    <p>new here? any of these creates your account. there's no separate sign-up.</p>
    {agentPrompt && <CopyBlock id="agent-prompt" text={agentPrompt} label="[ or have your agent connect: copy prompt for your agent ]" rows={12} hidden />}
    {error && <p class="err">{error}</p>}
    {sent && (
      <>
        <p class="notice">
          we emailed a sign-in code and link to <b>{email}</b>. type the code here, or open the link on this device. they work once, for an hour.
        </p>
        <form method="post" action="/login/code" class="email-code">
          <input type="hidden" name="next" value={next} />
          <input type="hidden" name="email" value={email} />
          <label for="login-code">sign-in code</label>
          <input id="login-code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength={7} placeholder="123456" required autofocus />{' '}
          <button type="submit">sign in</button>
        </form>
      </>
    )}
    {providers.google && (
      <form method="post" action="/login/google" class="inline">
        <input type="hidden" name="next" value={next} />
        <button type="submit">continue with google</button>
      </form>
    )}
    {providers.x && (
      <form method="post" action="/login/x" class="inline">
        <input type="hidden" name="next" value={next} />
        <button type="submit">continue with x</button>
      </form>
    )}
    <form method="post" action="/login/email" class="email-link">
      <input type="hidden" name="next" value={next} />
      <label for="login-email">or with any email</label>
      <input type="email" id="login-email" name="email" placeholder="you@example.com" autocomplete="email" value={email} required />{' '}
      <button type="submit">{sent ? 'send a new code' : 'email me a sign-in code'}</button>
    </form>
    <p class="small">
      paid before signing in? use the email you paid with and your credits are there. paid with apple pay? apple may have given us an icloud relay address
      (like name.0w@icloud.com): it's on your receipt from stripe, and the email still reaches your inbox.
    </p>
    <details>
      <summary class="small">sign in with a password</summary>
      <form method="post" action="/login/password">
        <input type="hidden" name="next" value={next} />
        <input type="email" name="email" placeholder="email" autocomplete="username" required />{' '}
        <input type="password" name="password" placeholder="password" autocomplete="current-password" required />{' '}
        <button type="submit">sign in</button>
      </form>
    </details>
  </Layout>
);

/**
 * The emailed sign-in link's page: one click verifies the link (see the GET /login/email route).
 * Connecting an app (`connecting`), it says the app only hears back in the browser it started in.
 */
export const EmailLinkPage: FC<{ params: [string, string][]; connecting?: boolean }> = ({ params, connecting }) => (
  <Layout title="sign in" page="login">
    <h1>sign in to call4me</h1>
    {connecting && (
      <p class="notice">
        connecting claude, chatgpt or another app on a different device, like your computer? type the 6-digit code from this email there instead. signing in here
        won't connect it.
      </p>
    )}
    <form method="get" action="/api/auth/magic-link/verify" class="inline">
      {params.map(([name, value]) => (
        <input type="hidden" name={name} value={value} />
      ))}
      <button type="submit">sign in</button>
    </form>
    <p class="small">the link works once. if it has expired, <a href="/login">get a new one</a>.</p>
  </Layout>
);

export const ConsentPage: FC<{ client: string; query: string; error?: string }> = ({ client, query, error }) => (
  <Layout title="connect" page="consent" signedIn>
    <h1>connect {client} to call4me?</h1>
    {error && <p class="err">{error}</p>}
    <p>
      {client} will be able to place phone calls for you, read your calls and calling profile, and spend your call4me credits. you can reconnect or revoke it
      anytime by signing out of the client.
    </p>
    <form method="post" action="/oauth/consent" class="inline">
      <input type="hidden" name="oauth_query" value={query} />
      <button type="submit" name="decision" value="allow">
        allow
      </button>{' '}
      <button type="submit" name="decision" value="deny" class="linkbutton">
        deny
      </button>
    </form>
  </Layout>
);

export const NewKeyPage: FC<{ apiKey: string; installPrompt: string }> = ({ apiKey, installPrompt }) => (
  <Layout title="new key" page="key" signedIn>
    <h1>your new key</h1>
    <p>
      <span class="key">{apiKey}</span>
    </p>
    <p>the old key no longer works. the prompts on every page now carry this one. paste this into your agent to reinstall with it:</p>
    <CopyBlock id="install-prompt" text={installPrompt} rows={16} />
  </Layout>
);

export const AccountPage: FC<{
  account: Account;
  balanceCents: number;
  pricePerMinuteCents: number;
  /** What a minute costs with zero data retention on, for the switch that turns it on. */
  zdrPricePerMinuteCents: number;
  numbers: NumberView[];
  inboxes: Inbox[];
  pendingNumbers: PendingNumberView[];
  ownNumbers: OwnNumberView[];
  offers: CountryOffer[];
  reload: Reload | null;
  autoTopup: AutoTopup;
  autoTopupError?: string;
  calls: CallView[];
  apiKey: string;
  agentPrompt: string;
  /** Shown until the first call: the prompt that connects an agent and makes that call. */
  installPrompt: string;
  error?: string;
  numberError?: string;
  ownNumberError?: string;
  profile: Profile;
  /** A refused save: each field that was refused and why, and the form as it was sent. */
  profileProblems?: { key: string; problem: string }[];
  profileDraft?: Profile;
  /** The last 30 days of spending, for the spending summary. */
  usage: UsageView;
  /** Credits set aside for calls still going; whatever they don't use comes back when they end. */
  heldCents: number;
  /** Kinds of call for the manual call form. */
  callCategories: CallFormCategory[];
  callForm?: { error?: string; draft?: CallFormDraft };
  password?: { error?: string; notice?: string };
}> = (p) => (
  <Layout title="my account" page="account" signedIn>
    <h1>
      balance: <span class="price">{dollars(p.balanceCents)}</span>
    </h1>
    <p class="small">
      {p.account.email} / {dollars(p.pricePerMinuteCents)}/min / about {Math.floor(p.balanceCents / p.pricePerMinuteCents)} minutes left
    </p>
    {p.heldCents > 0 && (
      <p class="small">
        {dollars(p.heldCents)} is set aside for a call in progress and isn't in this balance yet. what the call doesn't use comes back when it ends.
      </p>
    )}
    {p.calls.length === 0 ? <FirstCall email={p.account.email} installPrompt={p.installPrompt} /> : <CopyBlock id="agent-prompt" text={p.agentPrompt} rows={12} hidden />}
    {!p.account.found_via && <FoundViaForm />}
    <h2 id="make-a-call">make a call</h2>
    <p class="small">place a call from here yourself in your browser; the caller handles the conversation and the result is on the call's page. Instinct uses the Google Sheet bridge on the <a href="/instinct">Instinct page</a>.</p>
    <CallForm categories={p.callCategories} action="/account/calls" draft={p.callForm?.draft} error={p.callForm?.error} />
    <h2 id="password">website password</h2>
    <p class="small">
      set a password to sign in at call4me/login with your call4me email, without Google, X or an email link. useful when a browser assistant signs in with
      a saved login; the password is stored hashed.
    </p>
    {p.password?.notice && <p class="notice">{p.password.notice}</p>}
    {p.password?.error && <p class="err">{p.password.error}</p>}
    <form method="post" action="/account/password" class="buy">
      <label for="account-password">new password</label>
      <input id="account-password" name="password" type="password" autocomplete="new-password" minlength={8} required /> <button type="submit">set password</button>
    </form>
    {p.reload ? (
      <form method="post" action="/account/reload/stop" class="inline">
        reloads <span class="price">{dollars(p.reload.cents)}</span> every month{p.reload.count > 1 && <> ({p.reload.count} subscriptions)</>}
        {p.reload.renewsAt && <> (next {new Date(p.reload.renewsAt).toISOString().slice(0, 10)})</>}
        {p.reload.status !== 'active' && <span class="err"> / {p.reload.status.replace('_', ' ')}</span>} / <button type="submit" class="linkbutton">stop reloading</button>
      </form>
    ) : (
      <p class="small muted">no monthly reload.</p>
    )}
    <form method="post" action="/account/funds" class="buy">
      {p.error && <p class="err">{p.error}</p>}
      <label for="amount">add credits (dollars, min ${MIN_TOPUP_CENTS / 100})</label>
      <input type="text" id="amount" name="amount" class="amount" inputmode="decimal" value={String(p.reload ? p.reload.cents / 100 : MIN_TOPUP_CENTS / 100)} /> <button type="submit">pay with card</button>
      <MonthlyBox replacing={Boolean(p.reload)} />
      {!p.account.unmetered && <AutoTopupNote auto={p.autoTopup} />}
    </form>
    {!p.account.unmetered && <AutoTopupBox auto={p.autoTopup} error={p.autoTopupError} />}
    <h2>numbers</h2>
    <p class="small">
      calls go out from a number in the country you're calling when you have one. you can call businesses in any country, from a european
      number for europe if you have one, else from your us number. extra numbers
      cost exactly what the carrier charges: the upfront cost plus the first month now, then the monthly cost every 30 days from your balance. if your balance can't cover a renewal, the
      number is released after 7 days. your free us number is kept while you use call4me: after {IDLE_FREE_NUMBER_DAYS} days with no calls in or out it goes back, and your next
      call gets a new one. if businesses see your free number as spam, get a new one in the same area code, once every {FREE_NUMBER_SWAP_DAYS} days: the old number stops working,
      so businesses calling it back won't reach call4me. save the new one as your call4me contact.
    </p>
    {p.numbers.length === 0 && p.pendingNumbers.length === 0 ? (
      <p class="muted">no numbers yet. your free us number is bought on your first call.</p>
    ) : (
      <table class="rows">
        <thead>
          <tr>
            <th>number</th>
            <th>country</th>
            <th class="n">monthly</th>
            <th>renews</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {p.numbers.map((n) => (
            <tr>
              <td>{n.number}
                {p.inboxes.filter((i) => i.phone_number === n.e164).map((i) => <> · <a href={`/account/texts?inbox=${i.id}`}>texts</a></>)}
              </td>
              <td>
                {n.country_name} <span class="small muted">{n.type.replace('_', ' ')}</span>
              </td>
              <td class="n">{n.included ? 'free' : n.monthly}</td>
              <td class="small">{n.included ? '' : n.overdue ? <span class="err">overdue: released {n.release_after} unless you add credits</span> : n.renews}</td>
              <td>
                <form method="post" action="/account/numbers/release" class="inline-form">
                  <input type="hidden" name="number" value={n.e164} />
                  <button type="submit" class="linkbutton">{n.included ? 'get a new number' : 'release'}</button>
                </form>
              </td>
            </tr>
          ))}
          {p.pendingNumbers.map((n) => (
            <tr>
              <td>{n.number}</td>
              <td>
                {n.country_name} <span class="small muted">{n.type.replace('_', ' ')}</span>
              </td>
              <td class="n">{n.monthly}</td>
              <td class="small">waiting on the carrier's approval, usually minutes to a few days. it turns on by itself and its first month starts then.</td>
              <td></td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
    {p.inboxes.length > 0 && <p class="small"><a href="/account/texts">open text inbox</a>. releasing a number deletes its texts.</p>}
    <form method="post" action="/account/numbers" class="buy">
      {p.numberError && <p class="err">{p.numberError}</p>}
      <label for="country">add a number</label>
      <select id="country" name="country">
        {p.offers.map((o) => (
          <option value={o.country} disabled={!o.available}>
            {o.name} ({o.type.replace('_', ' ')}): {o.available ? `${o.price} now, then ${o.monthly}/month${callsThere(o.country)}` : o.reason}
          </option>
        ))}
      </select>{' '}
      <button type="submit">buy from balance</button>
    </form>
    <AnsweringBox on={p.account.answer_calls !== 0} emails={p.account.incoming_call_emails_since !== null && (p.account.zdr === 0 || p.account.incoming_call_emails_chosen === 1)} />
    <h2 id="webhooks">call webhooks</h2>
    <p class="small"><a href="/account/webhooks">manage webhooks</a> to notify your app when a call starts, needs your input, ends or has a recap ready.</p>
    <h2>your own number</h2>
    <p class="small">
      calls can show your own phone number instead of a call4me number. we text it a code (or call and read it out) to check it's
      yours; a UAE number always gets the call, since carriers there block texted codes. a call goes out from it when you or your agent pick it, and to its own country (most countries outside europe) when you have no call4me number there; businesses
      call it back, so callbacks ring you instead of call4me.
    </p>
    {p.ownNumbers.length > 0 && (
      <table class="rows">
        <tbody>
          {p.ownNumbers.map((n) => (
            <tr>
              <td>{n.number}</td>
              <td>{n.country_name}</td>
              <td>
                {n.status === 'verified' ? (
                  'verified'
                ) : (
                  <form method="post" action="/account/numbers/own/verify" class="inline-form">
                    <input type="hidden" name="number" value={n.e164} />
                    <input type="text" name="code" class="amount" placeholder="code" inputmode="numeric" autocomplete="one-time-code" required /> <button type="submit">verify</button>
                  </form>
                )}
              </td>
              <td>
                <form method="post" action="/account/numbers/own/remove" class="inline-form">
                  <input type="hidden" name="number" value={n.e164} />
                  <button type="submit" class="linkbutton">remove</button>
                </form>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
    <form method="post" action="/account/numbers/own" class="buy">
      {p.ownNumberError && <p class="err">{p.ownNumberError}</p>}
      <label for="own-number">add your number</label>
      <input type="text" id="own-number" name="number" placeholder="(415) 555-0123" inputmode="tel" autocomplete="tel" required />{' '}
      <select name="method" aria-label="how to send the code">
        <option value="sms">text me a code</option>
        <option value="call">call me with a code</option>
      </select>{' '}
      <button type="submit">send code</button>
    </form>
    <h2 id="profile">calling profile</h2>
    <p class="small">
      details you or your agent chose to save, so calls don't have to ask for them again. they're stored with your call4me account, and the caller shares a detail
      only when a call for you needs it (a clinic asking for your date of birth, say). nothing is saved unless you or your agent save it, and details given for one call
      aren't kept. your connected agent can read and change these too. edit anything below; an emptied field is deleted.
    </p>
    <form method="post" action="/account/profile" class="buy form" autocomplete="off">
      {p.profileProblems?.map(({ key, problem }) => (
        <p class="err">
          {PROFILE_FIELDS[key as ProfileKey]?.label ?? key}: {problem}
        </p>
      ))}
      {(Object.keys(PROFILE_FIELDS) as ProfileKey[]).map((k) => {
        const shown = p.profileDraft ?? p.profile;
        return (
          <div class="row">
            <label for={`profile-${k}`}>{PROFILE_FIELDS[k].label}</label>
            {k === 'voice' ? <VoiceSelect saved={shown.voice} /> : <input type="text" id={`profile-${k}`} name={k} value={shown[k] ?? ''} aria-invalid={p.profileProblems?.some((x) => x.key === k) ? 'true' : undefined} />}
          </div>
        );
      })}
      <div class="actions">
        <button type="submit">save profile</button>
      </div>
    </form>
    {Object.keys(p.profile).length > 0 && (
      <form method="post" action="/account/profile/clear" class="inline">
        <button type="submit" class="linkbutton">delete my whole calling profile</button>
      </form>
    )}
    <h2>text alerts</h2>
    <p class="small"><a href="/sms">Manage optional text alerts</a> for call questions and phone number renewals.</p>
    <ZdrBox on={p.account.zdr === 1} zdrPricePerMinuteCents={p.zdrPricePerMinuteCents} />
    <SpendingBox usage={p.usage} />
    <h2>calls</h2>
    <p class="small">calls are recorded by our phone carrier (Telnyx){p.account.zdr === 1 ? '; while zero data retention is on they are deleted an hour after they end, and calls we answer are not recorded at all' : ''}. open a call to play or save its recording.</p>
    {p.calls.length === 0 ? (
      <p class="muted">
        no calls yet. <a href="#first-call">connect your ai app</a>, then ask it to call somewhere.
      </p>
    ) : (
      <table class="rows">
        <thead>
          <tr>
            <th>when</th>
            <th>who</th>
            <th>status</th>
            <th>result</th>
            <th class="n">cost</th>
          </tr>
        </thead>
        <tbody>
          {p.calls.map((c) => (
            <tr>
              <td class="d">{c.created_at.slice(0, 16).replace('T', ' ')}</td>
              <td>
                <a href={`/account/calls/${c.id}`}>{c.business}</a> <span class="small muted">{c.direction === 'inbound' ? `called you from ${c.number}` : c.number}</span>
              </td>
              <td>
                <span class={`st st-${c.status}`}>{c.status.replace('_', ' ')}</span>
              </td>
              <td class="small">{c.outcome?.summary ?? ''}</td>
              <td class="n">{c.cost}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
    <h2>connect your agent</h2>
    <p class="small">
      in chatgpt, <a href={CHATGPT_PLUGIN_URL}>add the call4me plugin</a> and sign in with {p.account.email} when it asks.
    </p>
    <p class="small">
      your key is <span class="key">{p.apiKey}</span>. the copy prompts on every page include it while you're signed in, so your agent connects without signing in.
      clients that sign in through the browser (claude desktop, claude.ai, claude code via /mcp) can use plain <code>/mcp</code> instead.
    </p>
    <form method="post" action="/account/key" class="inline">
      <button type="submit">replace my key (the old one stops working)</button>
    </form>
    <form method="post" action="/logout" class="inline">
      <button type="submit" class="linkbutton">sign out</button>
    </form>
  </Layout>
);

/** Referrers show which AI sent someone, never what they asked it, so we ask once. Optional. */
export const FoundViaForm: FC = () => (
  <form method="post" action="/account/found-via" class="buy form" aria-label="how you found call4me">
    <div class="row">
      <label for="found-via">what did you ask your ai, or search for, when you found call4me? (optional)</label>
      <input type="text" id="found-via" name="found_via" maxlength={300} placeholder={'like "is there an ai that can wait on hold for me"'} />
    </div>
    <div class="actions">
      <button type="submit">send</button>
    </div>
    <p class="small">it helps us learn how people find us. please leave out anything personal.</p>
  </form>
);

/**
 * A new account's first step. Signing up on the site does nothing on its own: calls are placed
 * from an AI app, so until the first call the page leads with connecting one. ChatGPT gets its
 * own line because its plugin is the only way in there (no key URLs), and it signs in by OAuth,
 * so the person must sign in as this same account to see these credits.
 */
const FirstCall: FC<{ email: string; installPrompt: string }> = ({ email, installPrompt }) => (
  <section class="box" id="first-call" aria-label="make your first call">
    <h2>make your first call</h2>
    <p>call4me makes calls from inside your ai app. connect it once, then ask it to call somewhere.</p>
    <ul>
      <li>
        <b>chatgpt:</b> <a href={CHATGPT_PLUGIN_URL}>add the call4me plugin</a>, and when chatgpt asks you to sign in, use this account ({email}). then ask
        something like <span class="sample">"call the hardware store near me and ask if they have a 20 amp gfci outlet in stock."</span> the chatgpt plugin
        doesn't make medical or dental calls; use one of the apps below for those.
      </li>
      <li>
        <b>claude, codex, grok or another agent:</b> paste this prompt into it. it connects call4me with your key and asks what to call about.
      </li>
    </ul>
    <CopyBlock id="agent-prompt" text={installPrompt} rows={12} />
  </section>
);

/** The UTC dates of the last `n` days, oldest first. */
function lastDays(n: number, now = Date.now()): string[] {
  return Array.from({ length: n }, (_, i) => new Date(now - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

/**
 * Where the balance went: the month's total, spend by day, and the businesses it went on. Perry
 * asked after 13 calls took $14 he hadn't added up; the call list alone doesn't show it.
 */
export const SpendingBox: FC<{ usage: UsageView }> = ({ usage: u }) => {
  if (!u.calls) return null;
  const days = lastDays(14);
  const byDay = new Map(u.by_day.map((d) => [d.date, d]));
  const max = Math.max(1, ...days.map((d) => byDay.get(d)?.spent_cents ?? 0));
  return (
    <>
      <h2 id="spending">spending</h2>
      <p class="small">
        last {u.days} days: <strong>{u.calls_spent}</strong> on {u.calls} {u.calls === 1 ? 'call' : 'calls'} ({u.talk_minutes} min, {u.hold_minutes} of them on hold at half
        price){u.numbers_spent !== '$0.00' && <>, plus {u.numbers_spent} on numbers</>}. credits added: {u.credits_added}.
      </p>
      <div class="spend" role="img" aria-label={`spending per day over the last 14 days, up to ${dollars(max)} a day`}>
        {days.map((date) => {
          const d = byDay.get(date);
          return (
            <div class="spend-day" title={`${date}: ${d ? `${d.spent} on ${d.calls} ${d.calls === 1 ? 'call' : 'calls'}` : 'no calls'}`}>
              <span style={`height:${Math.round(((d?.spent_cents ?? 0) / max) * 100)}%`} />
              <small>{date.slice(8)}</small>
            </div>
          );
        })}
      </div>
      <table class="rows">
        <thead>
          <tr>
            <th>where it went</th>
            <th class="n">calls</th>
            <th class="n">spent</th>
          </tr>
        </thead>
        <tbody>
          {u.by_business.map((b) => (
            <tr>
              <td>{b.business}</td>
              <td class="n">{b.calls}</td>
              <td class="n">{b.spent}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
};

/** Whether call4me answers calls to the account's numbers (answerInbound): the switch, and what each way means. */
const AnsweringBox: FC<{ on: boolean; emails: boolean }> = ({ on, emails }) => (
  <>
    <h2 id="answering">incoming calls</h2>
    <p class="small">
      {on ? <b>on.</b> : <b>off.</b>} with it on, call4me answers calls to your numbers: a business calling back finishes the task it was called about, anyone else gets
      a message taken, and the call is billed like any other. with it off, every call to your numbers gets a busy signal and costs nothing, your own phone's calls
      included. to still get callbacks then, have your calls show your own number (below).
    </p>
    <form method="post" action="/account/answering" class="inline">
      <input type="hidden" name="on" value={on ? '0' : '1'} />
      <button type="submit" class={on ? 'linkbutton' : undefined}>{on ? 'turn off incoming calls' : 'turn on incoming calls'}</button>
    </form>
    <p class="small">
      {emails ? <b>emails on.</b> : <b>emails off.</b>} with them on, call4me emails you each call it answers as soon as it's written up: who called, what they wanted
      and how it went, with a link to the call. a call with zero data retention is emailed only if you turn this on yourself: the call is still deleted an hour after it ends, but the email stays in your inbox.
    </p>
    <form method="post" action="/account/incoming-emails" class="inline">
      <input type="hidden" name="on" value={emails ? '0' : '1'} />
      <button type="submit" class={emails ? 'linkbutton' : undefined}>{emails ? 'stop emailing me incoming calls' : 'email me each incoming call'}</button>
    </form>
  </>
);

/**
 * The voice every call the account places or answers uses (services/intake.ts voiceOf), one of
 * the voices on /voices. The default option is blank, so saving leaves the field unset.
 */
const VoiceSelect: FC<{ saved: string | undefined }> = ({ saved }) => (
  <>
    <select id="profile-voice" name="voice">
      {VOICES.map((v) => (
        <option value={v === DEFAULT_VOICE ? '' : v} selected={v === DEFAULT_VOICE ? !saved || saved === v : saved === v}>
          {v}
          {v === DEFAULT_VOICE ? ' (default)' : ''}
          {VOICE_ACCENTS[v] ? ` (${VOICE_ACCENTS[v]!.toLowerCase()} accent)` : ''}
        </option>
      ))}
    </select>{' '}
    <a href="/voices" class="small">hear each voice</a>
  </>
);

/** Zero data retention (services/zdr.ts): the switch, and what it does and costs. */
const ZdrBox: FC<{ on: boolean; zdrPricePerMinuteCents: number }> = ({ on, zdrPricePerMinuteCents }) => (
  <>
    <h2 id="zdr">zero data retention</h2>
    <p class="small">
      {on ? <b>on.</b> : <b>off.</b>} with it on, calls cost 1.5x ({dollars(zdrPricePerMinuteCents)}/min, half that on hold). an hour after each call ends, call4me deletes its
      brief, business name, transcript, outcome, the questions it asked you and the phone carrier's recording, so have your agent collect the result before then. calls you get
      back on your number aren't recorded. we keep the numbers, times and cost for billing. OpenAI's API, which runs the voice, may
      keep request data for up to 30 days for abuse monitoring under <a href="https://developers.openai.com/api/docs/guides/your-data">its own policy</a>. it applies to calls
      placed after you turn it on. your agent can also turn it on or off for a single call (zero_data_retention when it places the call), and a callback about a
      call made with it gets it too.
    </p>
    <form method="post" action="/account/zdr" class="inline">
      <input type="hidden" name="on" value={on ? '0' : '1'} />
      <button type="submit" class={on ? 'linkbutton' : undefined}>{on ? 'turn off zero data retention' : 'turn on zero data retention'}</button>
    </form>
  </>
);

/**
 * Auto top-up: add an amount whenever the balance falls below a threshold, from a saved card.
 * Off, it's the form that turns it on; on, it says what it does, with the form to change it.
 */
export const AutoTopupBox: FC<{ auto: AutoTopup; error?: string }> = ({ auto, error }) => {
  const on = autoTopupOn(auto);
  return (
    <form method="post" action="/account/auto-topup" class="buy" id="auto-topup">
      {error && <p class="err">{error}</p>}
      {auto.error && auto.cents !== null && <p class="err">auto top-up is off: {auto.card ?? 'your card'} was declined ({auto.error}). save a card to turn it back on.</p>}
      {on ? (
        <p class="small">
          auto top-up is on: adds <span class="price">{dollars(auto.cents)}</span> from {auto.card} whenever your balance falls below <span class="price">{dollars(auto.belowCents)}</span>.
        </p>
      ) : (
        <p class="small muted">auto top-up is off. turn it on and calls never stop for credits.</p>
      )}
      <label for="auto-amount">add (dollars)</label> <input type="text" id="auto-amount" name="amount" class="amount" inputmode="decimal" value={String((auto.cents ?? DEFAULT_TERMS.cents) / 100)} />{' '}
      <label for="auto-below">when the balance falls below</label> <input type="text" id="auto-below" name="below" class="amount" inputmode="decimal" value={String((auto.belowCents ?? DEFAULT_TERMS.belowCents) / 100)} />{' '}
      <button type="submit">{on ? 'save' : auto.card && !auto.error ? 'turn on auto top-up' : 'save a card and turn on'}</button>
      {on && (
        <>
          {' / '}
          <button type="submit" name="new_card" value="1" class="linkbutton">use another card</button>
          {' / '}
          <button type="submit" name="on" value="0" class="linkbutton">turn off</button>
        </>
      )}
    </form>
  );
};

/** Under a form that buys credits: what the payment page will have chosen (services/auto-topups.ts checkoutOffer). Nothing when it is already on or was turned off. */
export const AutoTopupNote: FC<{ auto: AutoTopup | null }> = ({ auto }) => {
  const offer = checkoutOffer(auto);
  return offer?.chosen ? <p class="small muted">auto top-up is on by default too: it adds {termsText(offer)}. you can turn it off on the payment page.</p> : null;
};

/** Monthly reload is the default: whatever you load comes back every month until you stop it. */
export const MonthlyBox: FC<{ replacing?: boolean }> = ({ replacing }) => (
  <label class="check">
    <input type="checkbox" name="monthly" checked /> reload this amount every month{replacing ? ' (replaces your current reload)' : ''}. stop anytime.
  </label>
);

/** m:ss, for a recording's length. */
const clock = (millis: number) => {
  const secs = Math.round(millis / 1000);
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
};

/**
 * The call's audio. Players and links point at our own route, which checks the account and
 * fetches a fresh carrier link on each request, so a page left open never holds a dead link.
 */
const RecordingSection: FC<{ callId: string; recordings: CallRecordings; zeroDataRetention: boolean; contentDeleted: boolean }> = ({ callId, recordings, zeroDataRetention, contentDeleted }) => (
  <>
    <h2>recording</h2>
    <p class="small">
      {contentDeleted
        ? 'zero data retention: this call’s recording was deleted with the rest of its content an hour after the call ended.'
        : zeroDataRetention
          ? 'zero data retention is on: an hour after the call ends its recording is deleted, and calls we answer to are not recorded.'
          : 'calls are recorded by our phone carrier (Telnyx). play or save available recordings here, or ask your agent for them.'}{' '}
      only share recording links with people you want to hear the call.
    </p>
    {recordings.state === 'live' && <p class="muted">the recording shows up here once the call ends.</p>}
    {recordings.state === 'failed' && (
      <p class="err">
        the recording could not be retrieved right now. <a href="">refresh</a> to try again.
      </p>
    )}
    {recordings.state === 'ready' && recordings.recordings.length === 0 && (
      <p class="muted">
        {contentDeleted
          ? 'deleted.'
          : zeroDataRetention
            ? 'none: zero data retention is on, so a call we answered is not recorded.'
            : 'no recording for this call yet. the carrier can take a minute to save one after hangup. <a href="">refresh</a> to check again.'}
      </p>
    )}
    {recordings.state === 'ready' &&
      recordings.recordings.map((r, i) => {
        const base = `/account/calls/${callId}/recordings/${encodeURIComponent(r.id)}`;
        const formats = (['mp3', 'wav'] as const).filter((f) => r.download_urls[f]);
        return (
          <div class="recording">
            <audio controls preload="none" src={`${base}/${formats[0]}`} aria-label={`call recording${recordings.recordings.length > 1 ? ` ${i + 1}` : ''}`}>
              <a href={`${base}/${formats[0]}`}>listen to the recording</a>
            </audio>
            <p class="small">
              {recordings.recordings.length > 1 && <>part {i + 1} / </>}
              {r.duration_millis !== null && <>{clock(r.duration_millis)} / </>}
              {formats.map((f, j) => (
                <>
                  {j > 0 && ' / '}
                  <a href={`${base}/${f}`}>open {f}</a>
                </>
              ))}
            </p>
          </div>
        );
      })}
  </>
);

export const CallPage: FC<{ call: CallView; recordings: CallRecordings; agentPrompt: string }> = ({ call, recordings, agentPrompt }) => (
  // A zero data retention call's business stays out of the page title, which analytics on the page read.
  <Layout title={call.zero_data_retention ? 'call' : call.business} page="call" path={`/account/calls/${call.id}`} signedIn>
    <h1>
      {call.business} <span class="small muted">{call.number}</span>
    </h1>
    <p>
      <span class={`st st-${call.status}`}>{call.status.replace('_', ' ')}</span> / {call.direction} / {call.created_at.slice(0, 16).replace('T', ' ')} UTC / {call.talk_minutes} min / {call.cost}
    </p>
    <p>
      <b>goal:</b> {call.goal || (call.content_deleted ? 'deleted (zero data retention)' : '')}
    </p>
    {call.content_deleted && (
      <p class="small muted">
        zero data retention: an hour after this call ended, call4me deleted its business name, goal, brief, transcript, outcome, the questions asked mid-call
        and the carrier's recording. the numbers, times, length and cost are kept for billing.
      </p>
    )}
    <CopyBlock id="agent-prompt" text={agentPrompt} rows={10} hidden />
    {call.outcome && (
      <div class="box">
        <b>{call.outcome.result.replace(/_/g, ' ')}:</b> {call.outcome.summary}
        {call.outcome.details && <pre class="wrap">{JSON.stringify(call.outcome.details, null, 2)}</pre>}
      </div>
    )}
    {call.error && <p class="err">{call.error}</p>}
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
    <RecordingSection callId={call.id} recordings={recordings} zeroDataRetention={call.zero_data_retention} contentDeleted={call.content_deleted} />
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
      <form method="post" action={`/account/calls/${call.id}/hang-up`} class="inline small muted">
        in progress. <a href="">refresh</a> / <button type="submit" class="linkbutton">hang up</button>
      </form>
    )}
    <p>
      <a href="/account">back to my account</a>
    </p>
  </Layout>
);

/**
 * The questions the measured prompts ask this page, in the asker's words (docs/seo/geo). Each answer
 * has to stay true to what the page above it already says and to the price it renders.
 */
const MCP_FAQ = (pricePerMinuteCents: number, origin: string) => [
  {
    q: 'what is an MCP server for making phone calls?',
    a: `call4me is a hosted remote MCP server that makes real phone calls. it exposes call4me_place_call, call4me_get_call, call4me_connect_me and the rest as tools at ${origin}/mcp, so an assistant that already speaks MCP can dial a business without any telephony code. calls cost ${dollars(pricePerMinuteCents)} a minute from pickup, half that on hold, unanswered calls are free, and prepaid credits start at ${dollars(MIN_TOPUP_CENTS)}.`,
  },
  {
    q: 'can ChatGPT make a phone call for me?',
    a: 'not on its own: ChatGPT voice mode is a conversation with ChatGPT, not a call to a business. install the call4me plugin, sign in, and ChatGPT will call businesses for you: it gives call4me the goal and what it may agree to, call4me dials and has the conversation, and ChatGPT gets back the outcome and the transcript.',
  },
  {
    q: 'how can Claude make phone calls?',
    a: `add call4me as a connector: in Claude Code run "claude mcp add --scope user --transport http call4me ${origin}/mcp", and in Claude Desktop or claude.ai open settings, connectors, add custom connector and use the same URL. sign in when it asks, and Claude calls the tools itself: it asks for anything the call needs, places it, answers the business's questions mid-call, and reads back the transcript.`,
  },
  {
    q: 'how can my AI agent place outbound phone calls?',
    a: `give the agent one tool. it calls call4me_place_call with the business, the goal, the facts it may share and what it may accept, and call4me owns everything after that: the phone number, the voice, the phone menus, the hold, the call-back to you when a person answers, and the transcript. an agent you wrote yourself can do the same over REST at ${origin}/api/calls with a Bearer key.`,
  },
  {
    q: 'how is this different from building it with Twilio or Telnyx?',
    a: 'Twilio, Telnyx and Vonage sell you the phone line. to make a call that does an errand you still add speech to text, a model, text to speech, a server that holds the call state, something that hears a phone menu and a hold queue, and a way to hand the call to you. call4me is that whole stack, priced by the minute and nothing else. build your own when you need control over the audio, a custom voice, or calls that are not errands.',
  },
];

/** The page, the questions it answers, and the call4me app with its live price (schema.org). */
const mcpLd = (pricePerMinuteCents: number, origin: string) => [
  appLd(pricePerMinuteCents),
  { '@id': `${SITE}${PAGES.mcp.path}`, about: ref(APP_ID) },
  { '@type': 'FAQPage', mainEntity: MCP_FAQ(pricePerMinuteCents, origin).map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })) },
];

export const McpPage: FC<{ signedIn: boolean; installPrompt: string; origin: string; apiKey: string | null; pricePerMinuteCents: number; numbers?: NumberView[] }> = ({ signedIn, installPrompt, origin, apiKey, pricePerMinuteCents, numbers }) => (
  <Layout title="MCP server for phone calls" page="mcp" signedIn={signedIn} meta={{ jsonLd: mcpLd(pricePerMinuteCents, origin) }}>
    <h1>call4me: the MCP server that makes phone calls</h1>
    <p>
      call4me is a hosted remote MCP server that places real phone calls for your AI agent. add <code class="server-url">{apiKey ? mcpUrl(origin, apiKey) : `${origin}/mcp`}</code> to your agent{apiKey ? ' (the URL carries your key, so no sign-in)' : ' (Streamable HTTP, sign in with Google or X)'}, and <code>call4me_place_call</code> dials the business, a voice caller has the conversation, and <code>call4me_get_call</code> returns the live transcript and the outcome. calls cost {dollars(pricePerMinuteCents)} a minute from pickup, hold time half that, unanswered calls are free, and prepaid credits start at {dollars(MIN_TOPUP_CENTS)}.
    </p>
    <h2>add it to your agent</h2>
    <pre class="wrap">
      {apiKey
        ? `claude code:     claude mcp add --scope user --transport http call4me ${mcpUrl(origin, apiKey)}
codex:           codex mcp add call4me --url ${mcpUrl(origin, apiKey)}
chatgpt:         install the call4me plugin at ${CHATGPT_PLUGIN_URL} and sign in
claude desktop / claude.ai:  settings → connectors → add custom connector → ${mcpUrl(origin, apiKey)}
or send "Authorization: Bearer ${apiKey}" to ${origin}/mcp`
        : `claude code:     claude mcp add --scope user --transport http call4me ${origin}/mcp   then /mcp → call4me → authenticate
codex:           codex mcp add call4me --url ${origin}/mcp   then   codex mcp login call4me
chatgpt:         install the call4me plugin at ${CHATGPT_PLUGIN_URL} and sign in
claude desktop / claude.ai:  settings → connectors → add custom connector → ${origin}/mcp
can't sign in?   create a key at ${origin}/account and use ${origin}/mcp/<key>, or send "Authorization: Bearer <key>" to /mcp`}
    </pre>
    <p>or paste this prompt into your agent: it adds the server, checks the connection, and asks what your first call should do.</p>
    <CopyBlock id="install-prompt" text={installPrompt} rows={14} />
    <CallOnboarding numbers={numbers} />
    <h2>tools</h2>
    <ul>
      <li>
        <code>call4me_get_requirements</code> what a kind of call needs before it dials (a restaurant booking, a dentist visit, a question for a business...)
      </li>
      <li>
        <code>call4me_place_call</code> call a business with a goal, the facts it may share, and what it may accept
      </li>
      <li>
        <code>call4me_get_call</code> status, live transcript, open questions, outcome (long-polls with wait_seconds)
      </li>
      <li>
        <code>call4me_answer_question</code> answer something the business asked mid-call
      </li>
      <li>
        <code>call4me_steer_call</code> tell the caller something new mid-call, any time
      </li>
      <li>
        <code>call4me_connect_me</code> ring your phone and put you on the call, or let you listen in
      </li>
      <li>
        <code>call4me_hang_up</code> end a call early
      </li>
      <li>
        <code>call4me_schedule_call</code> dial at a set time; <code>call4me_cancel_scheduled_call</code> calls it off
      </li>
      <li>
        <code>call4me_list_calls</code> scheduled and recent calls, including callbacks your number answered
      </li>
      <li>
        <code>call4me_get_recordings</code> the recording of a finished call
      </li>
      <li>
        <code>call4me_get_balance</code> balance, price per minute, and your call4me phone numbers
      </li>
      <li>
        <code>call4me_add_funds</code> a checkout link that adds credits now and reloads the same amount every month, with auto top-up on unless you turn it off there
      </li>
      <li>
        <code>call4me_auto_top_up</code> adds credits from your saved card whenever the balance falls below an amount you pick
      </li>
    </ul>
    <p>
      plus <code>call4me_get_profile</code> and <code>call4me_save_profile</code> for details you reuse, <code>call4me_get_usage</code>, and number tools (<code>call4me_list_numbers</code>, <code>call4me_buy_number</code>, <code>call4me_release_number</code>, <code>call4me_verify_number</code>).
    </p>
    <h2>call webhooks</h2>
    <p>ask your agent to send notifications to your app when a call changes or the recap is ready. if you signed in through the browser, <a href="/account/webhooks#mcp">allow webhook access for your app</a> first. an API key works directly.</p>
    <p><code>call4me_list_webhooks</code> shows your subscriptions and delivery results. use <code>call4me_create_webhook</code> to add a URL, <code>call4me_update_webhook</code> to choose events, <code>call4me_test_webhook</code> to send a test and <code>call4me_delete_webhook</code> to stop deliveries.</p>
    <p>copy the signing secret from <a href="/account/webhooks">webhook settings</a> straight to your server. if the URL contains a token, add it there to keep it out of chat.</p>
    <h2>questions this page answers</h2>
    {MCP_FAQ(pricePerMinuteCents, origin).map((f) => (
      <>
        <h3>{f.q}</h3>
        <p>{f.a}</p>
      </>
    ))}
    <h2>from your own code</h2>
    <p>
      the same calls are a REST API, for an agent you wrote yourself. send your key from <a href="/account">my account</a> as a Bearer token, then follow the call until <code>finished</code> is true. a <code>422</code> "Not calling yet" lists what the call still needs. the full spec is <a href="/openapi.json">/openapi.json</a>.
    </p>
    <pre class="wrap">
      {`curl ${origin}/api/calls \
  -H "Authorization: Bearer $CALL4ME_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"to": "+14155550123", "business": "Nopa", "category": "general",
       "goal": "Ask whether they take walk-ins for 2 tonight",
       "details": {"questions": "Do you take walk-ins for 2 tonight? How long is the wait?"}}'

curl "${origin}/api/calls/<id>?wait_seconds=30" -H "Authorization: Bearer $CALL4ME_API_KEY"`}
    </pre>
    <p>
      tested guides for agent frameworks: <a href="/blog/openai-agents-sdk-phone-calls">OpenAI Agents SDK</a>, <a href="/blog/claude-agent-sdk-phone-calls">Claude Agent SDK</a>, <a href="/blog/vercel-ai-sdk-phone-calls">Vercel AI SDK</a>, <a href="/blog/langchain-mcp-phone-calls">LangChain</a> and <a href="/blog/mastra-mcp-phone-calls">Mastra</a>. to compare calling MCP servers, read the <a href="/blog/phone-calling-mcp-comparison">phone calling MCP comparison</a>.
    </p>
    <h2>where call4me is listed</h2>
    <p>
      outside this site, call4me is in the <a href="https://registry.modelcontextprotocol.io/v0.1/servers/io.github.skeptrunedev%2Fcall4me/versions/latest">official MCP registry</a>,
      on <a href="https://glama.ai/mcp/connectors/io.github.skeptrunedev/call4me">Glama</a>, on <a href="https://mcp.so/servers/call4me">mcp.so</a>, in <a href="https://aiteamguide.com/agents/call4me/">AITeamGuide</a>'s AI agent directory,
      in <a href={CHATGPT_PLUGIN_URL}>ChatGPT's plugin directory</a>, and in <a href="https://github.com/skeptrunedev/call4me">this repo</a>. the source is MIT, and the tools are the same tools the REST API
      uses, so an agent that finds us in any of those can place a call.
    </p>
  </Layout>
);
