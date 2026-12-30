import type { FC } from 'hono/jsx';
import { Layout } from './layout';
import { formatPhone } from '../lib/phone';
import { OWN_TEXTS_PATH } from '../lib/text-schema';
import type { OwnNumberView } from '../services/numbers';
import { OWN_TEXTS_CONSENT_TEXT, SMS_CONSENT_TEXT, type SmsConsent } from '../services/sms-consent';
import type { Inbox } from '../services/texts';

export const SmsPage: FC<{
  signedIn: boolean;
  ownNumbers: OwnNumberView[];
  consent: SmsConsent | null;
  error?: string;
  saved?: boolean;
}> = ({ signedIn, ownNumbers, consent, error, saved }) => {
  const choices = ownNumbers.filter(n => n.status === 'verified' && n.country === 'US');
  return (
    <Layout title="text alerts" page="sms" signedIn={signedIn}>
      <h1>text alerts</h1>
      <p>call4me alerts, operated by Skeptrune LLC, lets you know when a call needs your input or a purchased phone number needs credits to renew.</p>
      <p>SMS alerts are coming soon. You can save your preference now. No alert texts are being sent yet.</p>
      {error && <p class="err" role="alert">{error}</p>}
      {saved && <p role="status">Your preference has been saved.</p>}
      {consent?.active && (
        <div class="box">
          <p>You have signed up for alerts at {consent.phone_number}. Texts will begin when the service is available.</p>
          <form method="post" action="/sms/stop">
            <button type="submit">turn off text alerts</button>
          </form>
        </div>
      )}
      {!signedIn && <p><a href="/login?next=/sms">Sign in</a> to choose a verified personal number and save your preference.</p>}
      {signedIn && choices.length === 0 && <p><a href="/account">Verify your US personal number in your account</a>, then return here to sign up. Verifying a number for calls does not sign you up for texts.</p>}
      <form method="post" action="/sms" class="buy">
        <label for="sms-number">your verified US personal number</label>
        <select id="sms-number" name="phone_number" required disabled={!signedIn || choices.length === 0}>
          <option value="">choose a number</option>
          {choices.map(n => <option value={n.e164}>{n.number}</option>)}
        </select>
        <label class="check" for="sms-consent">
          <input id="sms-consent" type="checkbox" name="consent" required />{' '}{SMS_CONSENT_TEXT}
        </label>
        <p class="small">Read the <a href="/terms#sms">SMS terms</a> and <a href="/privacy#sms">privacy policy</a>. Text alerts are optional. You can use call4me without signing up.</p>
        <button type="submit" disabled={!signedIn || choices.length === 0}>save text alert preference</button>
      </form>
      <p class="small">Need help? Email <a href="mailto:me@call4.me">me@call4.me</a>. Once texting is available, reply HELP for help or STOP to unsubscribe. You can also turn off alerts on this page.</p>
    </Layout>
  );
};

/** The consent wording exactly as stored, with its call4.me addresses as links. */
const linked = (text: string) => text.split(/(call4\.me\/[\w/#]+)/).map((part, i) => i % 2 ? <a href={part.slice('call4.me'.length)}>{part}</a> : part);

export const OwnTextsPage: FC<{
  signedIn: boolean;
  ownNumbers: OwnNumberView[];
  consent: SmsConsent | null;
  inboxes: Inbox[];
  error?: string;
  saved?: boolean;
  texted?: boolean;
}> = ({ signedIn, ownNumbers, consent, inboxes, error, saved, texted }) => {
  const choices = ownNumbers.filter(n => n.status === 'verified' && n.country === 'US');
  return (
    <Layout title="texts to my phone" page="smsMe" signedIn={signedIn}>
      <h1>texts to my phone</h1>
      <p>call4me texts, operated by Skeptrune LLC, lets your AI agent text your own phone from your call4me texting number, for example to pass on a reply it got for you.</p>
      <p>A call4me texting number only replies to people who texted it first. Opting in here lets it text your verified phone too. This is separate from <a href="/sms">text alerts</a>.</p>
      {signedIn && <p>{inboxes.length
        ? <>Your call4me texting {inboxes.length > 1 ? 'numbers' : 'number'}: {inboxes.map(i => formatPhone(i.phone_number)).join(', ')}.</>
        : 'You have no call4me texting number yet. Texting is available on active US call4me numbers.'}</p>}
      {error && <p class="err" role="alert">{error}</p>}
      {saved && <p role="status">Your preference has been saved.{texted && ' A confirmation text is on its way to your phone.'}</p>}
      {consent?.active && (
        <div class="box">
          <p>Texts to {formatPhone(consent.phone_number)} are on. If you replied STOP to your call4me number, text START to it to get texts again.</p>
          <form method="post" action={OWN_TEXTS_PATH + '/stop'}>
            <button type="submit">turn off texts to my phone</button>
          </form>
        </div>
      )}
      {!signedIn && <p><a href={'/login?next=' + OWN_TEXTS_PATH}>Sign in</a> to choose a verified personal number and opt in.</p>}
      {signedIn && choices.length === 0 && <p><a href="/account">Verify your US personal number in your account</a>, then return here to opt in. Verifying a number for calls does not sign you up for texts.</p>}
      <form method="post" action={OWN_TEXTS_PATH} class="buy">
        <label for="own-number">your verified US personal number</label>
        <select id="own-number" name="phone_number" required disabled={!signedIn || choices.length === 0}>
          <option value="">choose a number</option>
          {choices.map(n => <option value={n.e164}>{n.number}</option>)}
        </select>
        <label class="check" for="own-consent">
          <input id="own-consent" type="checkbox" name="consent" required />{' '}{linked(OWN_TEXTS_CONSENT_TEXT)}
        </label>
        <p class="small">Opting in is optional. You can use call4me without it.</p>
        <button type="submit" disabled={!signedIn || choices.length === 0}>get texts on my phone</button>
      </form>
      <p class="small">Need help? Email <a href="mailto:me@call4.me">me@call4.me</a> or reply HELP to a text. Reply STOP to opt out, or turn texts off on this page.</p>
    </Layout>
  );
};
