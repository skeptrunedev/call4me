import { THROWAWAY_DOMAINS } from './throwaway-domains.generated';

/**
 * Throwaway inbox services (guerrillamail, temp-mail and their thousands of rotating domains).
 * New accounts can't be opened with one: on Nov 27 one person scripted 25 accounts on four of
 * these domains for the free $5 each, and every one mailed Nick a signup notice and itself a
 * welcome email. No account that has ever paid uses one.
 */
let domains: Set<string> | undefined;

/**
 * Domains the public list lacks that free-credit farmers made up addresses on, refused the same
 * way. Kept here because npm run throwaway-domains replaces the generated list. siteradar.site:
 * a catch-all domain the same person moved to once throwaway inboxes were refused (Nov 27).
 * fimigsinas.shop: one of the rotating domains of a throwaway inbox service whose mail goes to
 * email.chatgpt.org.uk ("disposable inbox for verification codes"), an account opened on it (Dec 8).
 */
const ALSO_REFUSED = ['siteradar.site', 'fimigsinas.shop'];

/** Whether an address is at a throwaway inbox service, or at a subdomain of one. */
export function throwawayEmail(email: string): boolean {
  domains ??= new Set([...THROWAWAY_DOMAINS.split('\n'), ...ALSO_REFUSED]);
  const labels = email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase().replace(/\.$/, '').split('.');
  for (let i = 0; i < labels.length - 1; i++) if (domains.has(labels.slice(i).join('.'))) return true;
  return false;
}

/** What the sign-in page says when a new account is asked for with one. */
export const THROWAWAY_EMAIL_MESSAGE = "call4me can't open an account for a throwaway inbox. use your own email, or sign in with google or x.";
