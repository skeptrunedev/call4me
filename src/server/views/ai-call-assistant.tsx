import type { FC } from 'hono/jsx';
import { dollars } from '../services/accounts';
import { MIN_TOPUP_CENTS } from '../services/topups';
import { accountPath, PAGES, SITE } from '../lib/pages';
import { APP_ID, appLd, ref } from '../lib/entity';
import { VOICES } from '../voice/voices';
import { SAMPLE_LANGUAGES } from '../../content/voices';
import { EXAMPLES } from '../../content/examples';
import { CopyBlock, Layout } from './layout';
import { pricierDestinations } from './public';
import { zdrPrice } from '../lib/rates';
import { STUDENT_CREDIT_DOLLARS } from './students';

/** Recorded calls that show each part of the page: a booking, a reschedule, a hold and patch-in, a question, a stock check. */
const ASSISTANT_EXAMPLES = ['dinner-reservation', 'dentist-reschedule', 'spectrum-retention', 'internet-availability', 'costco-tire-order'].map((slug) => {
  const example = EXAMPLES.find((e) => e.slug === slug);
  if (!example) throw new Error(`ai call assistant example ${slug} is missing`);
  return example;
});

const list = (items: readonly string[]) => `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** The questions measured prompts ask this page, in the asker's words (docs/seo/geo). */
const assistantFaq = (perMinute: string) => [
  {
    q: 'what is the best AI to call businesses for me?',
    a: `it depends on what you already use, and which part of the call you want. if you own a Pixel 11 and pay for Google AI, Gemini's Call for Me is included and calls US businesses from your own number. Meta Muse is testing outbound business calls in limited rollout, Voyp offers pay-as-you-go credits in its own apps, and Callio is a flat-rate phone app for quick local calls where you do not hear the call. if you already work inside ChatGPT, Claude or Codex and want the call to happen there, with a live transcript, the answer coming back to your agent and the option to listen in or join, that is call4me: ${perMinute} from pickup, half price on hold, no subscription, and unanswered calls are free.`,
  },
  {
    q: 'which AI assistant can make phone calls on my behalf?',
    a: `several assistants can call businesses on your behalf today: Google Gemini ("Call for Me" on eligible Pixel 11 phones in the US), Meta Muse (limited beta for US businesses), standalone apps like Voyp, Callio and Pine AI, and call4me. call4me adds real phone calling to ChatGPT (as a plugin) and to Claude, Codex, Cursor, Grok Bot and other MCP assistants via https://call4.me/mcp: it calls from a free US number, handles phone menus and holds, asks you mid-call if the business needs a detail, and lets you listen in or join live for ${perMinute} from pickup with no subscription.`,
  },
];

/** The app itself, plus FAQPage schema for the questions this page answers. */
const assistantLd = (pricePerMinuteCents: number) => [
  appLd(pricePerMinuteCents),
  { '@id': `${SITE}${PAGES.aiCallAssistant.path}`, about: ref(APP_ID) },
  {
    '@type': 'FAQPage',
    mainEntity: assistantFaq(`${dollars(pricePerMinuteCents)}/min`).map((f) => ({
      '@type': 'Question',
      name: f.q,
      acceptedAnswer: { '@type': 'Answer', text: f.a },
    })),
  },
];

/** Product page for "AI call assistant" searches: what call4me does on a call, what it costs, and how to start. */
export const AiCallAssistantPage: FC<{ signedIn: boolean; pricePerMinuteCents: number; agentPrompt: string }> = ({ signedIn, pricePerMinuteCents, agentPrompt }) => {
  const perMinute = `${dollars(pricePerMinuteCents)}/min`;
  const faqs = assistantFaq(perMinute);
  return (
    <Layout title="AI call assistant that makes phone calls for you" page="aiCallAssistant" signedIn={signedIn} meta={{ jsonLd: assistantLd(pricePerMinuteCents) }}>
      <main>
        <h1>an AI call assistant that makes phone calls for you</h1>
        <p>
          call4me is an AI call assistant: an AI agent that places real phone calls to businesses for you. to have an AI call businesses for you, use an
          assistant built for people, not a business phone system: voice agent platforms like Bland, Vapi and Retell are for companies building their own
          phone agents, while <a href="/app-that-calls-businesses-for-you">apps for people</a> include Google's Gemini on a Pixel 11, Meta Muse, Voyp,
          Callio, Pine AI and call4me.
        </p>
        <p>
          it books and reschedules appointments, makes reservations, asks businesses the questions a website can't answer, gets through phone menus and
          waits on hold. when a person picks up, it can ring your phone and patch you in. you get back the outcome, the transcript and the recording.
        </p>
        <p>
          it's for anyone who already asks an AI assistant like ChatGPT, Claude or Codex for help and wants it to handle the phone part too.
          calls cost <b>{perMinute}</b> from pickup, half that on hold, with prepaid credits from {dollars(MIN_TOPUP_CENTS)}. unanswered calls are free.
          to start, <a href="/#buy">load credits</a>, paste one setup prompt into your assistant, and ask it to make the call.
        </p>

        {faqs.map((f) => (
          <>
            <h2>{f.q}</h2>
            <p>{f.a}</p>
          </>
        ))}

        <h2>what the AI phone agent does on a call</h2>
        <p>
          you tell your assistant what you want in plain words, like "move my thursday 3:30 dentist appointment to friday after 3." before it dials,
          call4me checks that it has everything that kind of call needs, and your assistant asks you for anything missing in one message. then the AI
          phone agent calls the business from a call4me number with your goal, the facts it may share, and what it may accept. it works through the
          phone menu and the hold, then has a normal conversation with whoever answers. if the business asks something only you know, the question
          comes back to your assistant mid-call, and the caller relays your answer on the line within a second or two. when the call ends, your assistant
          gets the outcome and the full transcript, and the recording is in <a href={accountPath(signedIn)}>your account</a>.
        </p>

        <h2>you can listen in or join the call</h2>
        <p>
          call4me can ring your own phone. ask your assistant to connect you "as soon as a person picks up" and you skip the hold music; hold time is
          still billed, at half the normal rate. you're on the call as soon as you answer, and the AI caller goes
          quiet while you talk. press * or hang up to leave, and it carries on with the task. if you'd rather just hear how it's going, ask to
          listen in: nobody on the call hears you, the caller keeps working, and you can press 1 anytime to join. if calls make you anxious, our
          guide to <a href="/phone-anxiety">phone anxiety</a> has scripts for the common ones and is honest about when to hand a call off.
        </p>
        <p>
          this matters when a business wants the account holder. on a <a href="/examples#spectrum-retention">call to spectrum</a>, the caller got through
          the menu and about 5 minutes of hold, the rep wouldn't change the account for an assistant, so the caller patched in the user, who got $55 a
          month for a year instead of $85.
        </p>

        <h2>AI voice calls that sound natural</h2>
        <p>
          there are {VOICES.length} caller voices: {list(VOICES)}. you can hear each one at phone quality on the <a href="/voices">voices page</a> and
          tell your assistant which to use. every voice speaks {list(SAMPLE_LANGUAGES.map((l) => l.name.toLowerCase()))}, and you can ask it to start
          in another language: on real calls to montreal businesses, the caller held the whole call in french.
        </p>
        <p>
          the caller calls <i>for</i> you and never claims to be you. it opens every call by saying an AI assistant is calling for you and that the call is recorded,
          and asks if that's okay. if someone sincerely asks, it tells the truth. it never reads out card numbers, bank details or passwords.
        </p>

        <h2>your AI phone number is free</h2>
        <p>
          every account gets a free US number, assigned on your first call. businesses see it as the caller ID, and when they call it back, call4me
          answers: a callback about an unfinished task tries to finish it, and anything else takes a message. your assistant lists those callbacks
          with your other calls. it isn't a hotline you dial to chat with an AI; you start every call by asking your assistant.
        </p>
        <p>
          you can verify your own phone number as the caller ID instead, and then callbacks go straight to your phone. for other supported destinations
          you can add a local call4me number. it costs exactly what our phone carrier charges us, no markup: its upfront cost plus the first month, then
          the monthly cost every 30 days from your credits. you can release a number anytime.
        </p>

        <h2>zero data retention for private calls</h2>
        <p>
          for sensitive medical, pharmacy, banking, legal, insurance or business calls, you can turn on{' '}
          <a href={`${accountPath(signedIn)}#zdr`}>zero data retention</a> in your account (or ask your assistant to set{' '}
          <code>zero_data_retention</code> on a single call) at 1.5x the call price ({dollars(zdrPrice(pricePerMinuteCents, 1))}/min at the standard rate).
          an hour after the call ends, call4me deletes the brief, business name, goal, transcript, outcome, mid-call questions and the Telnyx recording,
          skips third-party monitoring, and does not record callbacks it answers. only phone numbers, times, duration and billing records stay.
        </p>

        <h2>what call4me costs</h2>
        <table>
          <thead>
            <tr><th scope="col">what</th><th scope="col">price</th></tr>
          </thead>
          <tbody>
            <tr><td>a call, from pickup by a person or automated system</td><td>{perMinute}, rounded up to the minute. phone menus cost the same; hold time is half price.</td></tr>
            <tr><td>other countries</td><td>{pricierDestinations()}: every rate is on the <a href="/pricing#countries">pricing page</a></td></tr>
            <tr><td>zero data retention (optional, per account or per call)</td><td>1.5x ({dollars(zdrPrice(pricePerMinuteCents, 1))}/min at standard rate)</td></tr>
            <tr><td>unanswered, busy and failed calls</td><td>free</td></tr>
            <tr><td>your call4me US number</td><td>free</td></tr>
            <tr><td>extra numbers</td><td>our carrier's cost, no markup</td></tr>
            <tr><td>prepaid credits</td><td>from {dollars(MIN_TOPUP_CENTS)}. credits don't expire.</td></tr>
          </tbody>
        </table>
        <p>
          each call reserves its maximum cost up front and returns unused credit when it ends. ask your assistant to set a maximum call length to cap
          the cost. what you load reloads every month by default; untick it before paying or stop it anytime in <a href={accountPath(signedIn)}>your account</a>. auto top-up when you run low is on by default too, and can be turned off in the same places.
          students can ask for <a href="/students">${STUDENT_CREDIT_DOLLARS} in free credits</a>, approved by hand.
        </p>

        <h2>AI outbound calling for your own errands, not campaigns</h2>
        <p>
          call4me makes the outbound calls a person would make themselves: bookings, appointments and questions for a business. it is not an AI call
          bot for telemarketing, sales, surveys, debt collection or political calls, and it won't call people who didn't expect to hear from you. the
          same number can be called a few times a day, not more, and anyone who asks not to be called again is never called by call4me again. no
          emergency, premium-rate or shared-cost numbers. the full list is on the <a href="/rules">rules</a> page.
        </p>
        <p>
          if you want to build and run your own voice agents, with pathways, versions and analytics, a broader platform fits better. our{' '}
          <a href="/blog/bland-ai-alternatives">Bland AI comparison</a> covers where each one fits.
        </p>

        <h2>schedule calls for when the business is open</h2>
        <p>
          calls go out any time of day. if you want one approved call made at a set time instead, your assistant can schedule that one call up to 60 days
          ahead, and call4me dials only that approved call within a minute of that time. the brief is checked when you schedule it, so anything missing gets
          asked while you're still there, and credits are held only when it dials. give it every fact and everything it may accept up front: if an
          unexpected question comes up, the caller says you'll call back. you can check on a scheduled call or cancel it before it dials. the
          <a href="/blog/schedule-phone-calls-claude-code-codex">scheduling walkthrough</a> shows it from Claude Code and Codex.
        </p>

        <h2>real calls you can listen to</h2>
        <p>these are recorded calls call4me made, each with what was asked, what happened and a transcript:</p>
        <ul>
          {ASSISTANT_EXAMPLES.map((e) => (
            <li>
              <a href={`/examples#${e.slug}`}>{e.title}</a> ({e.business}): {e.outcome}
            </li>
          ))}
        </ul>
        <p>
          for longer reads, see <a href="/blog/ai-agent-that-makes-phone-calls">how an AI agent makes calls and gets tasks done for you</a> and{' '}
          <a href="/blog/how-long-to-reach-a-human">how long it takes to reach a human at 81 companies</a>.
        </p>

        <h2>how to start</h2>
        <ol class="steps">
          <li><a href="/#buy">load credits</a>, from {dollars(MIN_TOPUP_CENTS)}. no account needed first; sign in afterwards with the email you paid with.</li>
          <li>
            paste the setup prompt into your assistant. it works with Claude Code, Codex, Claude Desktop, claude.ai, ChatGPT, Grok Bot and other MCP
            clients, and Muse can build its own integration. the <a href="/mcp">install page</a> has the steps for each app.
          </li>
          <li>ask for a call like normal: "book me a table for 4 at nopa tomorrow around 7."</li>
        </ol>
        <CopyBlock id="agent-prompt" text={agentPrompt} rows={10} />
      </main>
    </Layout>
  );
};
