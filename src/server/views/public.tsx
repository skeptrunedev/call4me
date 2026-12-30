import type { FC } from 'hono/jsx';
import { raw } from 'hono/html';
import { dollars } from '../services/accounts';
import type { CountryOffer, NumberView } from '../services/numbers';
import { MAX_TOPUP_CENTS, MIN_TOPUP_CENTS } from '../services/topups';
import { DEFAULT_TERMS, MAX_PER_DAY, termsText, type AutoTopupTerms } from '../services/auto-topups';
import { AutoTopupNote, FoundViaForm, MonthlyBox } from './account';
import { accountPath, CHATGPT_PLUGIN_URL, PAGES, SITE, SITE_PITCH } from '../lib/pages';
import { DESTINATION_PRICE_CENTS, landlinesOnly, LISTED_PRICE_CENTS, zdrPrice } from '../lib/rates';
import { EMBARGOED } from '../lib/coverage';
import { CopyBlock, Layout } from './layout';
import { STUDENT_CREDIT_DOLLARS } from './students';
import { CallOnboarding } from './onboarding';
import type { RedditPixelEvent } from '../lib/reddit';
import { EXAMPLES } from '../../content/examples';
import { useStaticRender } from '../lib/static-render';
import { APP_ID, appLd, FOUNDER, ORG_ID, ORG_SAME_AS, ref } from '../lib/entity';

/** No sign-in needed: signed out, Stripe asks for an email and the credits wait on that email's account. */
export const BuyForm: FC<{ signedIn: boolean; error?: string; amount?: string }> = ({ signedIn, error, amount = String(MIN_TOPUP_CENTS / 100) }) => (
  <form method="post" action="/buy" class="buy" id="buy">
    {!signedIn && (
      <p class="no-account">
        <b>no account needed.</b> pay first, then we email a sign-in link to the address you paid with and the credits are waiting.
      </p>
    )}
    {error && <p class="err">{error}</p>}
    <label for="amount">amount in dollars (min ${MIN_TOPUP_CENTS / 100})</label>
    <input type="text" id="amount" name="amount" class="amount" inputmode="decimal" required value={amount} /> <button type="submit">pay with card</button>
    <MonthlyBox />
    {!signedIn && <AutoTopupNote auto={null} />}
  </form>
);

const regionName = new Intl.DisplayNames(['en'], { type: 'region' });

const placeName = (country: string) => (country === 'AE' ? 'the uae' : (regionName.of(country) ?? country).toLowerCase());

/** "cuba, iran, and north korea": the countries call4me doesn't call (lib/coverage.ts). */
const embargoedPlaces = () => new Intl.ListFormat('en', { type: 'conjunction' }).format([...EMBARGOED].map(placeName));

/** "calls to some countries cost more, up to $1.30/min": destinations billed above the standard rate (lib/rates.ts), in short. */
export const pricierDestinations = () => `calls to some countries cost more, up to ${dollars(Math.max(...Object.values(DESTINATION_PRICE_CENTS)))}/min`;

/**
 * Every destination whose mobiles are billed above the standard rate from the free US number,
 * grouped by that price, cheapest first, each with its landline price where that's lower, or marked
 * landlines only where the carrier connects no call to its mobiles (lib/rates.ts landlinesOnly).
 */
const destinationRates = () => {
  const byPrice = new Map<number, { place: string; landline: number; only: boolean }[]>();
  for (const [country, p] of Object.entries(LISTED_PRICE_CENTS)) byPrice.set(p.mobile, [...(byPrice.get(p.mobile) ?? []), { place: placeName(country), landline: p.landline, only: landlinesOnly(country) }]);
  return [...byPrice]
    .sort(([a], [b]) => a - b)
    .map(([cents, places]) => ({
      price: `${dollars(cents)}/min`,
      places: places
        .sort((a, b) => a.place.localeCompare(b.place))
        .map((p) => (p.only ? `${p.place} (landlines only)` : p.landline < cents ? `${p.place} (landlines ${dollars(p.landline)})` : p.place))
        .join(', '),
    }));
};

/** Short, everyday calls that show the whole idea in a listen: what you asked, then the call. */
const HOME_EXAMPLES = ['dinner-reservation', 'dentist-reschedule', 'eye-exam-booking', 'wheel-alignment-cost'].map((slug) => {
  const example = EXAMPLES.find((e) => e.slug === slug && e.audio);
  if (!example) throw new Error(`home example ${slug} is missing or has no audio`);
  return example;
});

/** "1 minute 25 seconds" -> "1:25" */
const clock = (duration: string) => {
  const minutes = Number(/(\d+) minutes?/.exec(duration)?.[1] ?? 0);
  const seconds = Number(/(\d+) seconds?/.exec(duration)?.[1] ?? 0);
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
};

/** One shared audio element behind the little players; tapping the bar seeks. */
const PLAYER_SCRIPT = `(function () {
  var audio = new Audio();
  audio.preload = 'none';
  var current = null;
  var clock = function (t) { t = Math.max(0, Math.floor(t)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
  var paint = function () {
    if (!current) return;
    var d = audio.duration || 0;
    current.querySelector('.bar span').style.width = (d ? audio.currentTime / d * 100 : 0) + '%';
    current.querySelector('.player-time').textContent = clock(audio.currentTime) + ' / ' + current.dataset.length;
  };
  var state = function (playing) {
    if (!current) return;
    current.classList.toggle('playing', playing);
    current.querySelector('.play').setAttribute('aria-label', (playing ? 'pause: ' : 'play: ') + current.dataset.title);
  };
  audio.addEventListener('timeupdate', paint);
  audio.addEventListener('play', function () { state(true); });
  audio.addEventListener('pause', function () { state(false); });
  audio.addEventListener('ended', function () { state(false); });
  document.querySelectorAll('.player').forEach(function (player) {
    var start = function (at) {
      if (current !== player) {
        if (current) { state(false); current.querySelector('.bar span').style.width = '0'; current.querySelector('.player-time').textContent = current.dataset.length; }
        current = player;
        audio.src = player.dataset.src;
      }
      if (at !== undefined) audio.currentTime = at;
      audio.play().catch(function (error) { if (error.name !== 'AbortError') throw error; });
    };
    player.querySelector('.play').addEventListener('click', function () {
      if (current === player && !audio.paused) audio.pause(); else start();
    });
    player.querySelector('.bar').addEventListener('click', function (event) {
      var rect = event.currentTarget.getBoundingClientRect();
      var ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      if (current === player && audio.duration) audio.currentTime = ratio * audio.duration;
      else { start(); audio.addEventListener('loadedmetadata', function once() { audio.removeEventListener('loadedmetadata', once); audio.currentTime = ratio * audio.duration; }); }
    });
  });
})();`;

export type HomePageProps = { origin: string; pricePerMinuteCents: number; signedIn: boolean; installPrompt: string; countries: CountryOffer[]; error?: string; amount?: string };

export const HomeRecordings: FC = () => (
  <>
    <section class="players" aria-label="real calls made by call4me">
      {HOME_EXAMPLES.map((e) => (
        <div class="player" data-src={e.audio} data-length={clock(e.duration)} data-title={e.title}>
          <button type="button" class="play" aria-label={`play: ${e.title}`}></button>
          <div class="player-body">
            <div class="player-ask">“{e.request}”</div>
            <div class="bar"><span></span></div>
            <div class="player-meta small"><a href={`/examples#${e.slug}`}>{e.business}</a> <span class="player-time">{clock(e.duration)}</span></div>
          </div>
        </div>
      ))}
    </section>
    <script>{raw(PLAYER_SCRIPT)}</script>
  </>
);

/** Where "get started" goes: sign up first (signed-in visitors pass straight through to their account), then load credits. */
export const GET_STARTED = '/login?next=/account';

export const HomeActions: FC = () => (
  <>
    <p class="hero-links"><a href={GET_STARTED}>get started</a> <a href={CHATGPT_PLUGIN_URL}>add it to chatgpt</a> <a href="/examples">more real calls</a> <a href="/mcp">works with chatgpt, claude, grok bot, muse, and all other agents</a></p>
  </>
);

export const HomeCredits: FC<HomePageProps> = (p) => (
  <>
    <div class="cols">
      <div>
        <h3>how it works</h3>
        <ol class="steps">
          <li>
            <svg class="step-graphic" viewBox="0 0 320 190" width="320" height="190" aria-hidden="true" focusable="false">
              <rect x="35" y="24" width="250" height="142" rx="5" fill="#fff" stroke="#ddddd6" />
              <path d="M35 62h250" stroke="#e5e5df" />
              <rect x="53" y="39" width="25" height="14" rx="2" fill="none" stroke="#77776d" />
              <path d="M54 44h23" stroke="#77776d" />
              <text x="89" y="50" font-size="12" fill="#66665f">call4me credits</text>
              <text x="54" y="103" font-size="30" font-weight="600" fill="#151515">{dollars(MIN_TOPUP_CENTS)}</text>
              <rect x="54" y="126" width="84" height="5" rx="1" fill="#e5e5df" />
              <rect x="54" y="137" width="55" height="5" rx="1" fill="#eeeee9" />
              <rect x="198" y="112" width="68" height="34" rx="3" fill="#ffb000" />
              <path d="M222 129h19m-6-6 6 6-6 6" fill="none" stroke="#151515" stroke-width="1.5" />
            </svg>
            load credits (<span class="price">from {dollars(MIN_TOPUP_CENTS)}</span>, reloads monthly unless you untick it, with auto top-up when you run low unless you turn it off). calls cost <span class="price">{dollars(p.pricePerMinuteCents)}/min</span> from pickup, including phone menus, and half that on hold. the maximum cost is held up front and settled when the call ends.
          </li>
          <li>
            <svg class="step-graphic" viewBox="0 0 320 190" width="320" height="190" aria-hidden="true" focusable="false">
              <rect x="28" y="15" width="264" height="160" rx="5" fill="#fff" stroke="#ddddd6" />
              <text x="46" y="41" font-size="13" font-weight="600" fill="#151515">ChatGPT</text>
              <path d="M28 54h264" stroke="#e5e5df" />
              <rect x="82" y="68" width="192" height="34" rx="8" fill="#f0f0eb" />
              <text x="96" y="89" font-size="12" fill="#55554e">Can you call for me?</text>
              <rect x="46" y="119" width="228" height="38" rx="4" fill="#fff" stroke="#ddddd6" />
              <text x="60" y="143" font-size="12" fill="#151515">call4me</text>
              <path d="m174 138 4 4 8-9" fill="none" stroke="#52864e" stroke-width="1.8" />
              <text x="194" y="143" font-size="11" fill="#52864e">connected</text>
            </svg>
            install the <a href={CHATGPT_PLUGIN_URL}>call4me plugin in ChatGPT</a> and sign in. tell ChatGPT what you need, and it can make the call for you.
          </li>
          <li>
            <svg class="step-graphic" viewBox="0 0 320 190" width="320" height="190" aria-hidden="true" focusable="false">
              <rect x="24" y="26" width="249" height="76" rx="5" fill="#fff" stroke="#ddddd6" />
              <text x="42" y="54" font-size="13" fill="#55554e">book me a table for 4 at nopa</text>
              <text x="42" y="74" font-size="13" fill="#55554e">tomorrow around 7</text>
              <path d="M146 103v26h30m-5-5 5 5-5 5" fill="none" stroke="#a5a59b" stroke-width="1.5" />
              <rect x="191" y="112" width="105" height="56" rx="4" fill="#fff" stroke="#ddddd6" />
              <path d="m211 127 5-2 5 8-4 3c3 5 5 7 10 10l3-4 8 5-2 5c-1 2-5 2-8 0-9-4-15-10-19-19-1-3 0-5 2-6Z" fill="#fff3cd" stroke="#b77900" stroke-width="1.4" />
              <path d="M246 132h30m-30 8h20m-20 8h25" stroke="#deded6" stroke-width="3" />
            </svg>
            ask for things like normal. <span class="sample">"book me a table for 4 at nopa tomorrow around 7."</span>
          </li>
        </ol>
      </div>
      <div>
        <h3>add credits</h3>
        <BuyForm signedIn={p.signedIn} error={p.error} amount={p.amount} />
        <p class="small">top up anytime from <a href={accountPath(p.signedIn)}>my account</a> or ask your agent (call4me_add_funds).</p>
      </div>
    </div>
  </>
);

export const HomeSetup: FC<HomePageProps> = (p) => (
  <>
    <h3>the prompt</h3>
    <p class="small">{p.signedIn ? 'this is what you paste into your agent. your key is already in it.' : 'this is what you paste into your agent. it signs you in; sign in here first and your key comes in the prompt instead.'}</p>
    <CopyBlock id="install-prompt" text={p.installPrompt} rows={12} />
  </>
);

export const HomeAbout: FC = () => (
  <>
    <h3>what it is</h3>
    <p>
      your personal AI assistant or coding agent gets one new ability: <b>make a phone call</b> through MCP.
      ask it to check cancellation rules, book an appointment or get an answer a website cannot give you.
      call4me calls the business, follows your brief, and brings the result back to the task your agent is already doing.
      see what the <a href="/ai-call-assistant">AI call assistant</a> does on a call, from waiting on hold to patching you in.
    </p>
    <p class="small">
      setup and calling guides: <a href="/blog/claude-code-phone-calls">claude code</a>, <a href="/blog/codex-phone-calls">codex</a>,
      {' '}<a href="/blog/meta-muse-ai-agent-phone-calls">muse</a>, <a href="/blog/instinct-ai-phone-calls">instinct</a>,
      {' '}<a href="/blog/t3-code-phone-calls">t3 code</a>.
      {' '}start with a task: <a href="/blog/ai-agent-that-makes-phone-calls">how an AI agent makes calls and gets things done for you</a>.
      {' '}compare personal superintelligence calling tools in the <a href="/superintelligence-calling-index">Superintelligence Calling Index</a>.
      {' '}topic hubs: <a href="/companies">customer service numbers</a>, <a href="/hold-times">measured hold times</a>,
      {' '}<a href="/cancel-subscription">cancel a subscription by phone</a> and the <a href="/blog/phone-calling-mcp-comparison">phone calling MCP comparison</a>.
    </p>
  </>
);

export const HomeStories: FC = () => (
  <>
    <section class="customer-stories" aria-labelledby="customer-stories">
      <h3 id="customer-stories">from people using call4me</h3>
      <figure>
        <p><b>$100 flight credit</b></p>
        <blockquote>“literally zero chance i was going to do that myself”</blockquote>
        <figcaption><a href="https://x.com/sheherenow_/status/2105785991839850786">@sheherenow_ on X</a><a class="customer-story-link" aria-label="Read the story about the $100 flight credit" href="/blog/customer-story-flight-credit">read the story <span aria-hidden="true">→</span></a></figcaption>
      </figure>
      <figure>
        <p><b>dinner reservation</b></p>
        <blockquote>“Booked a dinner reservation in one prompt. Only cost me 25 cents.”</blockquote>
        <figcaption><a href="https://x.com/rickmanelius/status/2105825199015030846">@rickmanelius on X</a><a class="customer-story-link" aria-label="Read the story about Rick’s dinner reservation" href="/blog/customer-story-rick-dinner-reservation">read the story <span aria-hidden="true">→</span></a></figcaption>
      </figure>
      <figure>
        <p><b>dental appointments that day</b></p>
        <blockquote>“Just got my mind blown by the call quality”</blockquote>
        <figcaption><a href="https://x.com/araa3185/status/2105740108926513203">@araa3185 on X</a><a class="customer-story-link" aria-label="Read the story about Araa’s dental appointments" href="/blog/customer-story-dental-appointments">read the story <span aria-hidden="true">→</span></a></figcaption>
      </figure>
      <figure>
        <p><b>found shoes at Men's Wearhouse</b></p>
        <blockquote>“this thing saved so much time.”</blockquote>
        <figcaption><a href="https://x.com/JoeFinberg/status/2105727961882398781">@JoeFinberg on X</a><a class="customer-story-link" aria-label="Read the story about Joe’s dress shoe search" href="/blog/customer-story-joe-dress-shoes">read the story <span aria-hidden="true">→</span></a></figcaption>
      </figure>
    </section>
  </>
);

export const HomePage: FC<HomePageProps> = (p) => (
  <Layout page="home" signedIn={p.signedIn} meta={{ jsonLd: [appLd(p.pricePerMinuteCents), { '@id': `${SITE}/`, about: ref(APP_ID), mainEntity: ref(APP_ID) }] }}>
    <section class="home-hero" aria-labelledby="home-title">
      <div class="home-hero-copy">
        {/* The big line is the slogan; the h1 is the one sentence that says what call4me is, for search and answer engines. */}
        <p class="home-title">let your agents<br />make phone calls</p>
        <h1 id="home-title" class="home-description">{SITE_PITCH}</h1>
        <HomeActions />
      </div>
      <div class="home-hero-media"><HomeRecordings /></div>
    </section>
    <section class="home-section home-about"><HomeAbout /></section>
    <section class="home-section home-credits"><HomeCredits {...p} /></section>
    <section class="home-stories"><div class="home-section"><HomeStories /></div></section>
    <section class="home-section home-setup"><HomeSetup {...p} /></section>
    <section class="home-section home-faq"><Faq {...p} /></section>
    <section class="home-section home-closing">
      <h2>let your agents make phone calls</h2>
      <a href={GET_STARTED} class="button">get started <span aria-hidden="true">→</span></a>
    </section>
  </Layout>
);

/** The faq on the home page and the rules page. */
export const Faq: FC<{ signedIn: boolean; pricePerMinuteCents: number; countries: CountryOffer[] }> = ({ signedIn, pricePerMinuteCents, countries }) => {
  const staticConfig = useStaticRender();
  const live = countries.filter((c) => c.available);
  return (
  <>
    <h3 id="faq">faq</h3>
    <div class="faq">
      <details>
        <summary>which countries can it call?</summary>
        <p>
          almost any: every country our phone carrier connects, except {embargoedPlaces()}. calls go out from a number you hold in the country,
          else (in europe) a european one, else your free us number. you can buy numbers abroad in <a href={accountPath(signedIn)}>my account</a>
          {staticConfig ? <span data-site-countries></span> : live.length > 0 ? <> (numbers available in {live.length} countries)</> : null}.
        </p>
      </details>
      <details>
        <summary>what does it cost?</summary>
        <p>
          from {dollars(pricePerMinuteCents)} per minute from pickup by a person or automated system, including phone menus, rounded up to the minute. time on hold is half price. prepaid credits start at {dollars(MIN_TOPUP_CENTS)}.
          each call reserves its maximum cost and returns unused credit when it ends. unanswered, busy, and failed calls are free.
        </p>
        <p>{pricierDestinations()}.</p>
        <p>monthly reload is on by default. untick it before paying or stop it in <a href={accountPath(signedIn)}>my account</a>. auto top-up is on by default too: it adds {termsText(DEFAULT_TERMS)}. turn it off on the payment page or in your account.</p>
        <p>every price, with what real calls cost, is on the <a href="/pricing">pricing page</a>.</p>
      </details>
      <details>
        <summary>can it wait on hold and ring me when someone answers?</summary>
        <p>
          yes. ask your agent to have call4me ring you as soon as a person picks up. it calls your saved phone, and you're on the call as soon as you answer. save your call4me number as a contact first, so call screening doesn't answer in your place.
          phone menus cost the same per minute as the conversation. whole minutes on hold cost half, and a call still on hold when it reaches its time limit keeps waiting instead of hanging up, as long as your credits cover it.
          ask your agent to set a maximum call length to cap the cost, or schedule the call for a quieter time.
        </p>
      </details>
      <details>
        <summary>do i need my own phone number?</summary>
        <p>
          no. call4me provides a free us number, and the agent answers callbacks to it.
          you can also verify your own number as caller ID; callbacks then go directly to your phone.
        </p>
      </details>
      <details>
        <summary>how do extra numbers work?</summary>
        <p>
          ask your agent (call4me_buy_number) or use <a href={accountPath(signedIn)}>my account</a>. a number costs exactly what our phone carrier charges us, no markup: its upfront
          cost plus the first month when you buy it, then the monthly cost every 30 days from your credits. your account page shows each country's price. if your credits
          can't cover a renewal, the number is released after 7 days. you can release a number anytime.
        </p>
      </details>
      <details>
        <summary>which agents does it work with?</summary>
        <p>
          claude code, codex, claude desktop, claude.ai, chatgpt, grok bot, and other MCP clients. muse can build its own integration, and instinct uses the tested
          <a href="/instinct">call4me Google Sheet bridge</a> where a custom MCP connector is not available.
          follow the <a href="/#install-prompt">setup prompt</a>; some apps need you to add the connector yourself.
          see the <a href="/blog/meta-muse-ai-agent-phone-calls">muse</a>, <a href="/blog/grok-connectors-mcp-phone-calls">grok</a> and <a href="/blog/instinct-ai-phone-calls">instinct</a> guides.
        </p>
      </details>
      <details>
        <summary>can i jump on the call myself?</summary>
        <p>
          yes. tell your agent to connect you "as soon as a person picks up" to skip the hold music, or ask during the call. call4me may also ring you if the business needs
          you to verify your account. your agent should tell you what number to expect; save it as a contact so call screening lets it ring through. you're on the call as soon as you answer; press * or hang up to hand it back.
          or ask to just listen in: nobody on the call hears you, the agent keeps working, and you press 1 anytime to join.
        </p>
      </details>
      <details>
        <summary>will they know it's an AI?</summary>
        <p>
          yes. the caller opens every call by saying an AI assistant is calling for you and that the call is recorded, and asks if that's okay. if someone sincerely asks whether it's an AI, it says yes. it calls for you and never claims to be you. see <a href="/rules">rules</a>.
        </p>
      </details>
      <details>
        <summary>are calls recorded? where can i listen?</summary>
        <p>yes. our phone carrier (Telnyx) records calls. after a call ends, open it in <a href={accountPath(signedIn)}>my account</a> to play or save its recording and read the transcript. you can also ask your agent for the recording. it can take a minute to appear after hangup.</p>
      </details>
      <details>
        <summary>who can it call?</summary>
        <p>businesses and services you want to reach, and people who know the call is coming, like your friends and family. no telemarketing, no surveys, no calling people who don't expect it, no emergency or premium-rate numbers.</p>
      </details>
    </div>
  </>
  );
};

export const WelcomePage: FC<{ apiKey: string | null; installPrompt: string; balanceCents: number; email: string; pending?: boolean; signedOut?: boolean; next?: string; numbers?: NumberView[]; redditEvents?: RedditPixelEvent[]; askFoundVia?: boolean; autoTopup?: AutoTopupTerms | null }> = (p) => (
  <Layout title="you're in" page="welcome" signedIn={!p.signedOut && !p.pending} redditEvents={p.redditEvents}>
    {p.pending ? (
      <>
        <h1>waiting for the payment to clear</h1>
        <p>refresh this page in a few seconds.</p>
      </>
    ) : p.signedOut ? (
      <>
        <h1>
          paid. <span class="price">{dollars(p.balanceCents)}</span> in credits for {p.email}
        </h1>
        <p>sign in to use them: we'll email a sign-in link to {p.email}. paid with apple pay? that can be an icloud relay address, and the link still reaches your inbox.</p>
        <form method="post" action="/login/email" class="inline">
          <input type="hidden" name="email" value={p.email} />
          <input type="hidden" name="next" value={p.next ?? '/account'} />
          <button type="submit">email me a sign-in link</button>
        </form>
        <p class="small">
          or <a href={`/login?next=${encodeURIComponent(p.next ?? '/account')}`}>sign in with google or x</a>: with the same email the credits are already there, and any other
          sign-in brings you back here to move them to that account.
        </p>
        {p.autoTopup && <p class="small">auto top-up is on: it adds {termsText(p.autoTopup)}. change it or turn it off in your account once you're signed in.</p>}
      </>
    ) : (
      <>
        <h1>
          paid. balance: <span class="price">{dollars(p.balanceCents)}</span>
        </h1>
        {p.autoTopup && <p class="small">auto top-up is on: it adds {termsText(p.autoTopup)}. change it or turn it off in <a href="/account#auto-topup">my account</a>.</p>}
        <CallOnboarding numbers={p.numbers} />
        {p.askFoundVia && <FoundViaForm />}
        {p.apiKey ? (
          <>
            <p>
              your key: <span class="key">{p.apiKey}</span>. it's already in the prompt below, and in the prompts on every page while you're signed in.
            </p>
            <p>copy this prompt into claude code, codex, claude desktop, or chatgpt. it installs call4me and tells your agent how to use it.</p>
            <CopyBlock id="install-prompt" text={p.installPrompt} rows={16} />
          </>
        ) : (
          <p>
            credits added. your existing key and connected agents keep working. need a new key? <a href="/account">my account</a>.
          </p>
        )}
        <p>
          <a href="/account">my account</a> shows your balance and every call with its transcript.
        </p>
      </>
    )}
  </Layout>
);

export const MessagePage: FC<{ title: string; message: string; signedIn?: boolean; status?: number }> = ({ title, message, signedIn }) => (
  <Layout title={title} signedIn={signedIn}>
    <h1>{title}</h1>
    <p>{message}</p>
    <p>
      <a href="/">back to call4me</a>
    </p>
  </Layout>
);

/**
 * The welcome email's add-credits link. Opening it creates nothing: mail scanners open every
 * link in an email, so the checkout starts only when a browser posts the form (on its own,
 * via the script, or from the button).
 */
export const AddCreditsPage: FC<{ path: string }> = ({ path }) => (
  <Layout title="add credits">
    <h1>add credits</h1>
    <p>taking you to checkout. credits reload monthly, and auto top-up adds more when you run low unless you turn it off on the payment page. you can stop either anytime from your account.</p>
    <form method="post" action={path} id="add-credits" class="inline">
      <button type="submit">continue to checkout</button>
    </form>
    <script>{raw("document.getElementById('add-credits').submit();")}</script>
  </Layout>
);

export const UnsubscribePage: FC<{ accountId: string; sig: string; token?: string }> = ({ accountId, sig, token }) => (
  <Layout title="unsubscribe">
    <h1>unsubscribe</h1>
    <p>stop getting emails from nick about call4me? your account and credits stay as they are.</p>
    <form method="post" action="/unsubscribe" class="inline">
      <input type="hidden" name="a" value={accountId} />
      <input type="hidden" name="s" value={sig} />
      {token && <input type="hidden" name="token" value={token} />}
      <button type="submit">unsubscribe</button>
    </form>
  </Layout>
);

export const RulesPage: FC<{ signedIn: boolean; pricePerMinuteCents: number; countries: CountryOffer[]; agentPrompt: string }> = ({ signedIn, agentPrompt, pricePerMinuteCents, countries }) => (
  <Layout title="rules" page="rules" signedIn={signedIn}>
    <h1>rules</h1>
    <CopyBlock id="agent-prompt" text={agentPrompt} rows={10} hidden />
    <p>call4me places calls a person would make themselves: bookings, appointments, questions for a business. it is not for anything else.</p>
    <ul>
      <li>numbers in any country. no emergency numbers, no premium-rate or shared-cost numbers.</li>
      <li>no telemarketing, sales, surveys, debt collection, political calls, or calls to people who didn't expect to hear from you.</li>
      <li>no harassment, threats, pranks, or pretending to be someone else. the caller always calls <i>for</i> you; it never claims to be you.</li>
      <li>the same number can be called a few times a day, not more. anyone who asks not to be called again is never called by call4me again.</li>
      <li>the caller opens every call by saying an AI assistant is calling for you and that the call is recorded, and asks if that's okay. if someone sincerely asks, it tells the truth. it calls for you and never claims to be you.</li>
      <li>calls are recorded by our phone carrier (Telnyx). after a call ends, open it in <a href={accountPath(signedIn)}>my account</a> to play or save the recording. a text transcript is kept there too. with <a href={`${accountPath(signedIn)}#zdr`}>zero data retention</a> on, both are deleted an hour after the call ends.</li>
      <li>the caller never reads out card numbers, bank details, or passwords.</li>
    </ul>
    <p>break these and the account is closed without a refund of the remaining balance.</p>
    <Faq signedIn={signedIn} pricePerMinuteCents={pricePerMinuteCents} countries={countries} />
  </Layout>
);

export const PrivacyPage: FC<{ signedIn: boolean; agentPrompt: string }> = ({ signedIn, agentPrompt }) => (
  <Layout title="privacy" page="privacy" signedIn={signedIn}>
    <h1>privacy policy</h1>
    <p>updated December 29, 2026</p>
    <p>This policy covers call4me at call4.me, our phone-calling service, and our connected tools, including the call4me plugin in ChatGPT. Contact <a href="mailto:me@call4.me">me@call4.me</a> with privacy questions or requests.</p>

    <h2 id="data">What we collect and why</h2>
    <ul>
      <li><strong>Account and sign-in information.</strong> We store your email, account identifier, and information supplied by your sign-in provider, such as your name and profile image. We store sign-in sessions, authorization grants and tokens, and a password hash for accounts that use password sign-in. This lets us identify you, protect your account, and authorize the clients you connect. Security records can include IP addresses, browser information, and request times.</li>
      <li><strong>Call requests and history.</strong> We store the destination number, business and task details you or your agent provide, scheduling information, answers you give during a call, call status, timing and charges, outcomes, text transcripts, and recording references. If you join a call or receive a callback, we also process your phone number and your part of the conversation. We use this information to make and manage the requested calls, return results, maintain your history, resolve problems, and prevent abuse.</li>
      <li><strong>Saved calling profile.</strong> If you choose to save details, we store fields such as your name, date of birth, phone number, address, and vehicle details so they can be reused for relevant calls. Some integrations outside the ChatGPT plugin also support health or dental insurance fields. Saving a profile is separate from giving details for one call; you can remove saved fields.</li>
      <li><strong>Payments.</strong> We store your balance, purchases, charges, and payment-provider references for billing and reconciliation. Stripe handles card payments; call4me does not receive your full card number or security code.</li>
      <li><strong>Support and email.</strong> We process the messages and contact details you send us to answer requests, plus delivery and subscription records for account emails and newsletters. Blog comments store the name, email, comment, IP address and posting time; your name and comment are public, but your email is not displayed. Blog likes use a browser identifier. If you answer the optional question about how you found call4me, we store your answer with your account and use it to understand how people find us.</li>
      <li><strong>Website and usage information.</strong> We process browser and device information, IP addresses, referring sites, landing pages, campaign and click identifiers, cookie identifiers, and account-linked usage events for site analytics and advertising measurement. The recipients and limits are described below.</li>
    </ul>

    <h2 id="chatgpt">Data used by the ChatGPT plugin</h2>
    <p>Connecting the plugin links it to your call4me account. We receive the inputs sent with a tool request, not your entire ChatGPT conversation. These inputs can include the business to call, the task, necessary contact or booking details, and answers you authorize your agent to pass along.</p>
    <p>The tools return information to your connected client, including the requested call status, outcome, transcript, recording links, saved profile fields, or balance. Your client processes those results under its own privacy settings and policy. Only send information needed for the task and information you have permission to share about another person.</p>
    <p>The ChatGPT plugin excludes medical and dental appointment categories and health-insurance profile fields. Do not send protected health information, government identifiers, payment-card details, passwords, API keys, or one-time authentication codes in call briefs, profiles, or tool inputs. Sign in through the dedicated authorization flow, not by putting credentials into a chat or call request.</p>

    <h2 id="recipients">Who receives information</h2>
    <ul>
      <li><strong>The people and businesses you call</strong> receive the information shared during the conversation to carry out your task. They may keep their own records. Anyone you share a recording link with may be able to use it while it remains valid.</li>
      <li><strong>Cloudflare</strong> hosts our application, databases, call-session state, and operational logs. <strong>Telnyx</strong> carries calls and processes phone numbers, call metadata, and recorded audio.</li>
      <li><strong>OpenAI</strong> processes call instructions, relevant calling details, live audio, transcripts, and generated responses for the voice agent, its supporting reasoning, and call summaries. This API processing is separate from your use of ChatGPT as the connected client.</li>
      <li><strong>Stripe</strong> processes payments. <strong>Google or X</strong> handles the sign-in method you choose. Our email service, normally <strong>Fastmail</strong>, processes message addresses and content to deliver account, support, and newsletter emails.</li>
      <li><strong>Your connected client</strong> receives tool results as described above. Our service providers may process information outside your country. Their separate retention and legal obligations can apply to information they receive.</li>
    </ul>
    <p>All the above categories exclude text messaging originator opt-in data and consent; this information will not be shared with any third parties.</p>

    <h2 id="analytics">Analytics, advertising measurement, and cookies</h2>
    <p>We use Google Analytics and Ahrefs Web Analytics to understand site visits, and Meta and Reddit to measure our ads. Website scripts receive visit and browser information. Some account events are also sent from our servers, including when a connected agent uses call4me without an open browser.</p>
    <ul>
      <li><strong>Google Analytics</strong> receives browser identifiers, our internal account identifier, a one-way hash of your email when available, acquisition information, and sign-up, purchase, and call-usage events. Our server-side events do not include call destinations, briefs, transcripts, or audio.</li>
      <li><strong>Meta</strong> receives browser and ad-click identifiers, IP address and browser type when available, a hashed account identifier, and sign-up, purchase and call-placement events. Our conversion payloads do not include your email, phone number, name, destination, or conversation content.</li>
      <li><strong>Reddit</strong> receives click and campaign information, available browser information, hashed account and email identifiers, purchase amounts, and milestones such as a first completed call, returning use, or a resolved task. Our conversion payloads exclude phone numbers, destinations, call categories, briefs, transcripts, recordings, and detailed outcomes.</li>
    </ul>
    <p>Hashed identifiers are pseudonymous, not anonymous: a recipient may match them to information it already holds. We keep first-visit attribution and paid Reddit visit records so we can connect later purchases and usage to their source.</p>

    <h2 id="texts">Private text messages</h2>
    <p>If you enable a text inbox, Telnyx and mobile carriers process your messages. We store encrypted message bodies, phone numbers, timestamps, delivery status and permission records. We remove the inbox and its history when you give up the number, transfer it, share it with other accounts or have the inbox removed. This does not erase copies held by recipients, apps or carriers.</p>
    <p>Your account API key can read and send texts. For apps connected through OAuth, you choose which apps can read texts or send them for you in <a href="/account/texts">your inbox</a>. Revoking access stops future requests. Turning on zero data retention pauses texting and keeps earlier messages.</p>
    <p>If you opt in to call4me texts on your own phone, we store your verified number, the consent wording you accepted, the time of your choice, and any later withdrawal. We also record STOP, START and HELP replies and other requests to stop texting, so we can honor them.</p>

    <h2 id="sms">Text alerts</h2>
    <p>call4me alerts is operated by Skeptrune LLC. If you choose optional SMS alerts, we store your verified phone number, the consent wording you accepted, the time of your choice, and any later withdrawal. We use these records to manage call attention and phone number renewal notifications and honor your preferences.</p>
    <p>Mobile information, SMS consent, and SMS subscription records are not sold or shared with third parties or affiliates for marketing or promotional purposes. They are shared only with service providers, including Telnyx and mobile carriers, as necessary to operate the messaging service, honor your preferences, or comply with legal requirements. SMS consent does not authorize advertising use of your phone number.</p>
    <p>You can withdraw consent at <a href="/sms">text alert preferences</a> or, once messages are available, by replying STOP. We retain consent and withdrawal records to document your choices and prevent unwanted messages. Contact <a href="mailto:me@call4.me">me@call4.me</a> for questions or deletion requests.</p>

    <h2 id="retention">How long information is kept</h2>
    <ul>
      <li><strong>Zero data retention:</strong> an account can turn it on in <a href={`${accountPath(signedIn)}#zdr`}>my account</a>, for 1.5 times the call price, and an agent can ask for it on a single call. For each call placed or answered while it is on, each call placed with it, and each callback about such a call, an hour after the call ends we delete its brief, business name and goal, transcript, outcome, mid-call questions and answers, and the Telnyx recording, and we do not record calls it answers. We keep the phone numbers, times, duration and charges for billing and abuse prevention. OpenAI's abuse-monitoring retention described below still applies to the requests that run the call.</li>
      <li><strong>Account records and text call history:</strong> apart from zero data retention calls, there is currently no automatic age-based deletion. Account details, call briefs, transcripts, outcomes, schedules, and balance history remain stored until removed through an account or data-deletion request. Disconnecting a plugin or not using the service does not delete these records.</li>
      <li><strong>Saved profiles:</strong> fields remain until you remove them or request account deletion. Removing a profile field does not erase a copy already used in an earlier call or shared with a business.</li>
      <li><strong>Call recordings:</strong> Telnyx stores the audio. Its <a href="https://support.telnyx.com/en/articles/5377454-call-recording">published recording policy</a> currently states that recordings are stored for one year unless deleted earlier, and that this maximum may change. We do not guarantee availability for that whole period. An expiring download link is not deletion of the underlying audio. Contact us to request earlier removal of a recording.</li>
      <li><strong>Sign-in and authorization:</strong> our browser sessions are configured for up to 400 days and renew with active use. OAuth access tokens last seven days; refresh tokens can last ten years and rotate when used. Tokens can be revoked before expiry. These are access lifetimes, not promises to erase the associated account, authorization records, or call history when a token expires.</li>
      <li><strong>Our cookies:</strong> first-visit attribution lasts up to 365 days, paid Reddit visitor and visit cookies up to 90 days, and the blog reader cookie up to 365 days. The blog database bookmark cookie lasts up to ten minutes. Browsers may remove cookies earlier. Attribution copied into our database has no automatic age-based expiry; deleting a cookie does not delete that copy.</li>
      <li><strong>Blog, email, support, and measurement records:</strong> stored comments, subscription and delivery records, support correspondence, attribution records, and conversion-delivery records do not currently have a fixed automatic deletion period. Unsubscribing stops the relevant emails but keeps the subscription record, including its unsubscribed status, so we can honor that choice. Ask us about removing these records.</li>
      <li><strong>Provider logs and copies:</strong> providers may retain security logs, backups, payment records, and diagnostic data on their own schedules. For example, OpenAI's <a href="https://developers.openai.com/api/docs/guides/your-data">API data controls</a> describe default abuse-monitoring retention of up to 30 days, with legal and safety exceptions and separate rules for stored application data. We do not promise immediate erasure of every provider copy when data is removed from call4me. Contact us for help with provider-held data related to your account.</li>
    </ul>

    <h2 id="controls">Your choices and deletion requests</h2>
    <ul>
      <li><strong>View and correct:</strong> use <a href={accountPath(signedIn)}>my account</a> or the connected tools to review your calls and available recordings. Your saved calling profile is on that page too, where you can edit or delete any field or the whole profile; connected tools can do the same with call4me_get_profile and call4me_save_profile (an empty string removes a field). Only save details you want reused.</li>
      <li><strong>Disconnect:</strong> remove the plugin or connection in your client's settings to stop using it there. Contact us if you also need help revoking access. Disconnecting, signing out, and deleting an account are different actions.</li>
      <li><strong>Email choices:</strong> use the unsubscribe link in the relevant newsletter or promotional email. This does not stop essential account or support messages, or automatically delete subscription records.</li>
      <li><strong>Browser controls:</strong> your browser can block or clear cookies and block third-party scripts. This can affect sign-in and preferences. These controls do not by themselves stop account-linked events sent from our servers or delete information already shared. Contact us about objecting to measurement or requesting removal of associated data; there is currently no in-product account-wide analytics switch.</li>
      <li><strong>Access, deletion, and other privacy requests:</strong> email <a href="mailto:me@call4.me">me@call4.me</a> from the address associated with your account. Say whether the request concerns your account, particular calls or recordings, profile, comments, newsletter, or measurement data. We may need to verify account ownership before acting. Account and call-history deletion is handled by support, not by a plugin tool.</li>
    </ul>
    <p>Some records may need to be retained for applicable legal, payment, fraud-prevention, or dispute obligations; ask us about the reason and applicable period for your request. Deletion from call4me does not recall information already shared with a business, exported by you, or stored in your connected client's conversation. Those recipients have their own controls.</p>
    <p>We may update this policy as the service changes; the date above identifies this version. Privacy questions and requests always go to <a href="mailto:me@call4.me">me@call4.me</a>.</p>
    <CopyBlock id="agent-prompt" text={agentPrompt} rows={10} hidden />
  </Layout>
);

/** Coverage of call4me. Each link was checked live and names call4me before it was listed. */
const PRESS = [
  { outlet: 'runtimewire', title: 'call4me lets Claude Code and Codex make phone calls', url: 'https://runtimewire.com/article/call4me-ai-phone-calls-claude-code-codex', date: 'October 1, 2026' },
  { outlet: 'runtimewire', title: "call4me's customer service call test", url: 'https://runtimewire.com/article/call4me-customer-service-ai-call-test', date: 'October 8, 2026' },
];

/** What call4me is and who builds it, so people and answer engines can tell it apart from similarly named apps. */
export const AboutPage: FC<{ signedIn: boolean }> = ({ signedIn }) => (
  <Layout title="about" page="about" signedIn={signedIn} meta={{ jsonLd: [{ '@id': `${SITE}${PAGES.about.path}`, '@type': 'AboutPage', about: ref(ORG_ID), mainEntity: ref(ORG_ID) }] }}>
    <h1>about call4me</h1>
    <p>
      call4me is the phone for your AI agent. connect it to Claude Code, Codex, Claude Desktop, ChatGPT or another agent over MCP, and your agent can
      call businesses for you: book and reschedule appointments, make restaurant reservations, ask questions, wait on hold and get through phone
      menus. when the caller needs something mid-call it asks your agent, and your agent gets back the outcome and a full transcript.{' '}
      <a href="/examples">listen to real calls</a> or <a href="/mcp">install it in your agent</a>.
    </p>
    <p>call4me is one word with a 4, and it lives at call4.me. it is not affiliated with other apps that have similar names.</p>

    <h2 id="founder"><span id="nick">who builds it</span></h2>
    <p>
      call4me is built by <a href="https://x.com/skeptrune">{FOUNDER.name}</a>, a Y Combinator founder who previously raised $3.5M in venture capital and was head of engineering at an a16z-backed Series B startup. before call4me, Nick founded Trieve, and he is a multiple-time Hacker News front-page writer.
    </p>
    <blockquote>i'm nicholas khami, a y combinator founder. i've raised $3.5M in venture capital personally and was head of engineering at a series b a16z startup.</blockquote>
    <p class="small">
      Nick writes the <a href="/blog">call4me blog</a> and is on <a href="https://x.com/skeptrune">x</a> (21k followers),{' '}
      <a href="https://www.linkedin.com/in/nkhami/">linkedin</a> (10k followers) and <a href="https://github.com/skeptrunedev">github</a>.
      his X followers include Marc Andreessen and the CEO of Perplexity.
    </p>

    <h2 id="open">source and directories</h2>
    <ul>
      <li>the source code is on <a href="https://github.com/skeptrunedev/call4me">github</a>.</li>
      <li>call4me is listed in the <a href={ORG_SAME_AS[1]}>official MCP registry</a> as io.github.skeptrunedev/call4me.</li>
    </ul>

    <h2 id="press">press</h2>
    <ul>
      {PRESS.map((p) => (
        <li>
          <a href={p.url}>{p.title}</a>, {p.outlet}, {p.date}
        </li>
      ))}
    </ul>

    <h2 id="methodology">how we report calls and hold times</h2>
    <p>
      call4me places real calls with its AI phone agent and publishes the recordings, timestamps and outcomes so readers and reviewers can check the evidence.
      every post says what we called, when we called, and whether the number or phone tree was verified on a real call.
    </p>
    <ul>
      <li><strong>Recorded evidence:</strong> recorded calls and edited excerpts are embedded in the posts and collected on the <a href="/examples">examples page</a>.</li>
      <li><strong>Measured hold times:</strong> time to a person is read from the timestamped transcript, from the start of the published recording to the first live person, with the source line behind every time on <a href="/hold-times">customer service hold times by company</a>.</li>
      <li><strong>Open data:</strong> the hold-times dataset and the <a href="/superintelligence-calling-index">Superintelligence Calling Index</a> include CSV and JSON downloads under CC BY 4.0.</li>
      <li><strong>Corrections:</strong> links and claims point to the company pages, filings and datasets used; send a correction with a source to <a href="mailto:me@call4.me">me@call4.me</a>.</li>
    </ul>

    <h2 id="contact">contact</h2>
    <p>
      email <a href="mailto:me@call4.me">me@call4.me</a>. for help with an account or a call, see <a href="/support">support</a>. what call4me will
      and will not call for is in the <a href="/rules">rules</a>.
    </p>
  </Layout>
);

/** Other apps' prices, each read from that app's own page or store listing on PRICES_CHECKED. Re-check before changing the date. */
const PRICES_CHECKED = 'November 5, 2026';
const CALLIO_MONTHLY_CENTS = 999;
const OTHER_APP_PRICES = [
  { name: 'Callio', url: 'https://apps.apple.com/us/app/callio-ai-phone-concierge/id6756395481', price: '$5.99 a week or $9.99 a month', note: 'unlimited calls to US businesses, in English. summary and transcript afterward; you can\'t join the call.' },
  { name: 'Voyp', url: 'https://voyp.app/', price: 'free plan with credits, or $2.99 a month', note: '100 credits cost $1.49. calls spend credits per minute at a rate that depends on the number and country, and the site doesn\'t state it in dollars.' },
  { name: 'Mitra', url: 'https://www.getmitra.com/pricing', price: 'from $30 a month', note: 'includes 5 call hours, so $0.10 a minute if you use them all.' },
  { name: 'Pine', url: 'https://www.19pine.ai/pricing', price: 'from $99.9 a month, billed annually', note: 'PINE Plus. no percentage fee on bills it negotiates.' },
];

/** Every price in one place, from the same constants the dialer bills with, so the page can't drift from the charge. */
export const PricingPage: FC<{ signedIn: boolean; pricePerMinuteCents: number }> = ({ signedIn, pricePerMinuteCents }) => {
  return (
    <Layout title={`AI phone call app pricing: ${dollars(pricePerMinuteCents)} a minute`} page="pricing" signedIn={signedIn} meta={{ jsonLd: [appLd(pricePerMinuteCents), { '@id': `${SITE}${PAGES.pricing.path}`, about: ref(APP_ID) }] }}>
      <h1>AI phone call app pricing</h1>
      <p>
        calls cost <b>{dollars(pricePerMinuteCents)} a minute</b> from pickup, and half that on hold. there is no subscription and no per-seat fee: you load
        prepaid credits, from {dollars(MIN_TOPUP_CENTS)}, and each call is paid from them. unanswered, busy and failed calls are free, and so is your US number.
      </p>

      <h2 id="cheapest">the cheapest AI phone call app for you</h2>
      <p>
        paying by the minute is the cheapest way to make a call from an AI agent if you only call a few times a month: call4me is <b>{dollars(pricePerMinuteCents)} a minute</b> from
        pickup, with no subscription, no monthly fee and no per-seat fee, so a month with no calls costs nothing when the monthly reload is off. a 5 minute call
        costs {dollars(pricePerMinuteCents * 5)}, and unanswered, busy and failed calls are free.
      </p>
      <p>
        a flat plan wins once you call a lot: Callio's {dollars(CALLIO_MONTHLY_CENTS)} a month equals about {Math.floor(CALLIO_MONTHLY_CENTS / pricePerMinuteCents)} minutes
        of call4me, and Mitra's included hours work out cheaper per minute if you use them all.
      </p>
      <table class="rows stats">
        <thead>
          <tr><th>app</th><th>price</th><th>what you get</th></tr>
        </thead>
        <tbody>
          <tr><td>call4me</td><td data-label="price">{dollars(pricePerMinuteCents)}/min, credits from {dollars(MIN_TOPUP_CENTS)}</td><td data-label="what you get">no subscription required. listen in or join any call, from ChatGPT, Claude, Codex or another AI app.</td></tr>
          {OTHER_APP_PRICES.map((a) => (
            <tr><td><a href={a.url}>{a.name}</a></td><td data-label="price">{a.price}</td><td data-label="what you get">{a.note}</td></tr>
          ))}
        </tbody>
      </table>
      <p class="small">
        other apps' prices are from their own pages on {PRICES_CHECKED}. more of them are compared in <a href="/blog/ai-apps-that-make-calls-for-you">AI apps that make phone calls for you</a>.
        voice agent platforms like Bland, Vapi and Retell price by the minute too, but they are for companies building their own phone agents.
      </p>

      <h2 id="calls">what a call costs</h2>
      <table class="rows stats">
        <thead>
          <tr><th>part of the call</th><th class="n">price</th></tr>
        </thead>
        <tbody>
          <tr><td>talking, and phone menus, from pickup by a person or automated system</td><td class="n" data-label="price">{dollars(pricePerMinuteCents)}/min</td></tr>
          <tr><td>whole minutes on hold</td><td class="n" data-label="price">half price</td></tr>
          <tr><td>unanswered, busy and failed calls</td><td class="n" data-label="price">free</td></tr>
          <tr><td><a href={`${accountPath(signedIn)}#zdr`}>zero data retention</a>: each call's transcript, outcome and recording deleted an hour after it ends</td><td class="n" data-label="price">1.5x ({dollars(zdrPrice(pricePerMinuteCents, 1))}/min)</td></tr>
        </tbody>
      </table>
      <p>
        time is rounded up to the minute. each call reserves its maximum cost before it dials and returns the unused credit when it ends. ask your agent
        to set a maximum call length to cap the cost. a call still on hold when it reaches its time limit keeps waiting instead of hanging up, as long as
        your credits cover it.
      </p>

      <h2 id="examples">what real calls cost</h2>
      <ul>
        <li>a dinner reservation: <a href="/blog/customer-story-rick-dinner-reservation">Rick's table for two at Farmer's Grain</a> took 56 billed seconds and cost 25 cents.</li>
        <li>a hospital billing call where an AI assistant answered first: <a href="/blog/how-to-negotiate-a-hospital-bill">HCA Florida Northside</a>, 5 minutes 53 seconds, cost $1.25 on October 26, 2026.</li>
        <li>a hospital billing call with about 5 minutes on hold: <a href="/blog/how-to-negotiate-a-hospital-bill">Cleveland Clinic</a>, 12 minutes 26 seconds, cost $2.75 the same day.</li>
      </ul>
      <p>how long companies keep you waiting is on <a href="/hold-times">customer service hold times by company</a>.</p>

      <h2 id="credits">credits</h2>
      <ul>
        <li>load {dollars(MIN_TOPUP_CENTS)} to {dollars(MAX_TOPUP_CENTS)} at a time. credits don't expire.</li>
        <li>what you load reloads every month by default. untick it before paying, or stop it anytime in <a href={accountPath(signedIn)}>my account</a>; credits already loaded stay.</li>
        <li>auto top-up is on by default too: it charges your card for {termsText(DEFAULT_TERMS)}. turn it off on the payment page, or change the amounts or turn it off anytime in <a href={accountPath(signedIn)}>my account</a>.</li>
        <li>students get ${STUDENT_CREDIT_DOLLARS} in free credits, approved by hand: see <a href="/students">call4me for students</a>.</li>
      </ul>

      <h2 id="numbers">phone numbers</h2>
      <ul>
        <li>every account gets a free US number, and the agent answers callbacks to it.</li>
        <li>you can also verify your own number as caller ID; callbacks then go directly to your phone.</li>
        <li>extra numbers cost exactly what our phone carrier charges us, no markup: the upfront cost plus the first month when you buy one, then the monthly cost every 30 days from your credits. your account page shows each country's price.</li>
      </ul>

      <h2 id="countries">countries</h2>
      <p>
        call4me calls every country our phone carrier connects, except {embargoedPlaces()}. calls cost {dollars(pricePerMinuteCents)}/min, the us and canada
        included, except to these countries, where a call from your free us number to a mobile costs:
      </p>
      <ul>
        {destinationRates().map((r) => (
          <li>
            <b>{r.price}</b>: {r.places}
          </li>
        ))}
      </ul>

      <p>
        voip and other numbers that are neither a landline nor a mobile can cost more, up to {dollars(Math.max(...Object.values(DESTINATION_PRICE_CENTS)))}/min. calls from a number you
        hold in the country, or from a european number to europe, often cost less. your agent is told each call's price when it places it.
      </p>

      <p><a href="/#buy">load credits</a> or <a href="/mcp">install call4me in your agent</a>.</p>
    </Layout>
  );
};

export const SupportPage: FC<{ signedIn: boolean; agentPrompt: string }> = ({ signedIn, agentPrompt }) => (
  <Layout title="support" page="support" signedIn={signedIn}>
    <h1>support</h1>
    <CopyBlock id="agent-prompt" text={agentPrompt} rows={10} hidden />
    <p>
      email <a href="mailto:me@call4.me">me@call4.me</a> with what happened and, for a call, its id (call_...) from your agent or <a href={accountPath(signedIn)}>my account</a>. a person
      answers, usually the same day.
    </p>
    <ul>
      <li>a call went wrong: open it in <a href={accountPath(signedIn)}>my account</a> for the outcome and the full transcript, and send us the call id. time from pickup, including phone menus and hold time (at half price), is billed; unanswered, busy and failed calls are free.</li>
      <li>credits and the monthly reload: your balance and reload are in <a href={accountPath(signedIn)}>my account</a>, where you can stop the reload and auto top-up anytime. credits already loaded stay and don't expire.</li>
      <li>connecting your agent: the <a href="/mcp">install page</a> has the steps for each app. in chatgpt, install the <a href={CHATGPT_PLUGIN_URL}>call4me plugin</a> and sign in when it asks.</li>
      <li>someone you don't know called from a call4me number: tell us the number and we stop calls to yours.</li>
      <li>deleting your account: email us from the address you signed in with, and we delete the account, its calling profile and its call history.</li>
    </ul>
  </Layout>
);

export const TermsPage: FC<{ signedIn: boolean; agentPrompt: string }> = ({ signedIn, agentPrompt }) => (
  <Layout title="terms" page="terms" signedIn={signedIn}>
    <h1>terms</h1>
    <p>updated December 29, 2026</p>
    <CopyBlock id="agent-prompt" text={agentPrompt} rows={10} hidden />
    <ul>
      <li>credits are prepaid and don't expire. a call holds its maximum cost from your balance before it dials and settles when it ends: time from pickup by a person or automated system, including phone menus, with hold time at half price, rounded up to the minute. the rest of the hold comes back.</li>
      <li>by default, what you load reloads every month: the same amount is charged to your card and added as credits. stop it anytime from your account; credits already loaded stay.</li>
      <li>auto top-up is also on by default when you buy credits: we save the card you pay with and charge it for {termsText(DEFAULT_TERMS)}, at most {MAX_PER_DAY} times a day. the payment page shows the amounts and lets you turn it off before you pay, and you can change or turn it off anytime from your account.</li>
      <li>unanswered, busy, and failed calls are free.</li>
      <li>you're responsible for the calls you ask for and must follow the <a href="/rules">rules</a>.</li>
      <li>the service is provided as is. a call can fail, get something wrong, or end without a result; check anything important.</li>
    </ul>
    <h2 id="texts">Private text messages</h2>
    <p>call4me texts is a texting program operated by Skeptrune LLC on selected US numbers. Texts are written and sent for you by your AI agent, or by you from your inbox, from your call4me number. Message frequency varies. Message and data rates may apply.</p>
    <p>Texts are replies only. Your number can text someone only after they text it first. It can also text your own verified phone after you opt in on the <a href="/sms/me">texts to my phone</a> page. Only send texts you approve, and honor any request to stop.</p>
    <p>call4me texts is for your own personal tasks. No business use, marketing, or bulk messaging: don't use it to text a business's own customers, send promotions, or contact people who did not text you first.</p>
    <p>Anyone can reply STOP to opt out, or START to opt back in. Reply HELP for help, or email <a href="mailto:me@call4.me">me@call4.me</a>. Carriers are not liable for delayed or undelivered messages. Delivery is not guaranteed.</p>
    <p>Releasing or transferring a number deletes its text history. See <a href="/privacy#texts">how we handle texts</a>.</p>

    <h2 id="sms">call4me alerts SMS terms</h2>
    <p>Skeptrune LLC operates call4me alerts, an optional SMS program for questions that need your attention during calls and warnings about purchased phone number renewals. Message frequency varies with your account activity. Message and data rates may apply. Consent is not a condition of purchase or use of call4me.</p>
    <p>Sign up at <a href="/sms">text alert preferences</a> by selecting your verified personal number and explicitly agreeing to receive texts. Alerts are not sending yet; saved preferences apply when the service becomes available.</p>
    <p>Once messages are available, reply STOP to unsubscribe. You will receive a confirmation, and no further program messages will be sent unless you sign up again. Reply HELP for help, or email <a href="mailto:me@call4.me">me@call4.me</a>. You may also withdraw consent on the preferences page at any time.</p>
    <p>Carriers are not liable for delayed or undelivered messages. Texts may not arrive in time to resolve a live call or prevent a number release, so check your account and keep your contact details current. See our <a href="/privacy#sms">SMS privacy policy</a> for how we handle your mobile information and consent.</p>
  </Layout>
);
