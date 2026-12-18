// Fastmail session discovery: https://www.fastmail.com/dev/
// Email creation and submission: https://www.rfc-editor.org/rfc/rfc8621.html
import { execFileSync } from 'node:child_process';
import { promises as systemDns } from 'node:dns';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

const MAX_ATTACHMENT_BYTES = 20_000_000;
const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';
export const SENDER = { name: 'Nick Khami', email: 'me@skeptrune.com' };

export function parseMessage(source) {
  const match = typeof source === 'string' && /^Subject: ([^\r\n]+)\n\n([\s\S]+)$/.exec(source.replace(/\r\n/g, '\n'));
  if (!match || !match[1].trim() || !match[2].trim()) throw new Error('Message file needs a Subject: line, a blank line, and a body');
  return { subject: match[1].trim(), text: match[2].trim() };
}

/** Monospace, wrapped and boxed, so a prompt to paste reads as one thing to copy. */
const CODE_STYLE = 'white-space: pre-wrap; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 13px; background: #f6f8fa; border: 1px solid #d0d7de; border-radius: 6px; padding: 12px;';

/**
 * The email's HTML: blank lines separate paragraphs, [text](https://...) is a link, and lines
 * between two ``` lines are a code block, kept exactly as written (e.g. a prompt to paste into an agent).
 */
export function messageHtml(text) {
  const escape = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const lineHtml = (line) => escape(line).replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
  const prose = (part) => part.split(/\n\s*\n/).map((paragraph) => `<p>${paragraph.split('\n').map(lineHtml).join('<br>')}</p>`).join('\n');
  // Splitting on the fence lines puts each code block at an odd index.
  return text
    .split(/^```[^\n]*$/m)
    .map((part, i) => (i % 2 ? `<pre style="${CODE_STYLE}">${escape(part.replace(/^\n|\n$/g, ''))}</pre>` : part.trim() && prose(part.trim())))
    .filter(Boolean)
    .join('\n');
}

export const statusAfterDraft = (status) => ['new', 'drafted', 'no_contact'].includes(status) ? 'drafted' : status;

/** Webmail domains, where a reply from the domain isn't a reply from the person's company. */
const WEBMAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'live.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'fastmail.com']);
const AUTO_REPLY_SUBJECT = /auto(matic)?[- ]?reply|out of (the )?office|\booo\b|on vacation|away from (the )?office/i;
const AUTO_REPLY_TEXT = /\b(i am|i'm|i will be) (currently )?(out of (the )?office|away|on (vacation|leave|holiday))/i;

/**
 * Whether someone we cold emailed should get another follow-up, from the mailbox alone: a bounce
 * naming their address since the first send stops it ('bounced'), and so does a reply from anyone at
 * their company, or from them at a webmail address ('replied'). Out-of-office replies don't count.
 * Otherwise it returns the last email we sent them, for the follow-up to reply to in its thread.
 */
export async function followupCheck(client, { email, sentAt, sender = SENDER.email }) {
  const address = email.trim().toLowerCase();
  const domain = address.split('@')[1];
  const after = searchAfter(sentAt);
  const ids = async (...conditions) => (await client.search({ filter: { operator: 'AND', conditions }, limit: 50 })).ids ?? [];
  const bounces = await ids({ after }, BOUNCE, { text: address });
  if (bounces.length) return { stop: 'bounced', emailIds: bounces };
  const inbound = await ids({ after }, { from: WEBMAIL.has(domain) ? address : `@${domain}` });
  if (inbound.length) {
    const { list = [] } = await client.read(inbound);
    const replies = list.filter((e) => !e.from?.some((f) => f.email?.toLowerCase() === sender)
      && !AUTO_REPLY_SUBJECT.test(e.subject ?? '') && !AUTO_REPLY_TEXT.test(e.preview ?? ''));
    if (replies.length) return { stop: 'replied', emailIds: replies.map((e) => e.id) };
  }
  const [lastSentId] = await ids({ from: sender }, { to: address });
  if (!lastSentId) throw new Error(`No email from ${sender} to ${address} to follow up on`);
  return { stop: null, lastSentId, autoReplies: inbound.length };
}

const BOUNCE = { operator: 'OR', conditions: [{ from: 'mailer-daemon' }, { from: 'postmaster' }] };
/** JMAP `after` for mail since a send, a minute early so a clock skew can't hide the first bounce. */
const searchAfter = (ms) => new Date(ms - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** The addresses a bounce has named since `since` (ms). One search when nothing bounced, one per address when something did. */
export async function bouncedSince(client, addresses, since) {
  const found = async (...conditions) => ((await client.search({ filter: { operator: 'AND', conditions: [{ after: searchAfter(since) }, BOUNCE, ...conditions] }, limit: 1 })).ids ?? []).length > 0;
  if (!(await found())) return [];
  const hits = [];
  for (const address of addresses) if (await found({ text: address.trim().toLowerCase() })) hits.push(address);
  return hits;
}

/** DNS answers that say a name has no such record, as opposed to a lookup that got no answer. */
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA']);
const unanswered = (host, error) => new Error(`DNS lookup for ${host} got no answer (${error.code ?? error.message}); try again`, { cause: error });

/** Whether host has an IPv4 or IPv6 address. Throws when a lookup got no answer. */
async function hasAddress(dns, host) {
  for (const method of ['resolve4', 'resolve6']) {
    try {
      if ((await dns[method](host)).length) return true;
    } catch (error) {
      if (!NO_RECORD.has(error.code)) throw unanswered(host, error);
    }
  }
  return false;
}

/**
 * Why mail to an address would bounce, from DNS alone, or null when it has somewhere to go. Mail goes
 * to the domain's MX hosts, or to the domain itself when it has no MX (RFC 5321 section 5.1), and an
 * MX of "." takes no mail (RFC 7505). This catches what DNS shows, like an MX naming a host that no
 * longer exists, not a mailbox the server turns away. A lookup that got no answer (a timeout, SERVFAIL)
 * throws, so a network blip never marks anyone unreachable.
 */
export async function mailDomainProblem(address, dns = systemDns) {
  const domain = /@([^@\s]+)$/.exec(address.trim())?.[1].toLowerCase();
  if (!domain) return 'the address has no domain';
  let mx;
  try {
    mx = await dns.resolveMx(domain);
  } catch (error) {
    if (error.code === 'ENOTFOUND') return `${domain} does not exist`;
    if (error.code !== 'ENODATA') throw unanswered(domain, error);
    mx = [];
  }
  if (!mx.length) return (await hasAddress(dns, domain)) ? null : `${domain} has no mail server`;
  const hosts = mx.filter((record) => record.exchange && record.exchange !== '.').toSorted((a, b) => a.priority - b.priority).map((record) => record.exchange);
  if (!hosts.length) return `${domain} accepts no mail`;
  let failure;
  for (const host of hosts) {
    try {
      if (await hasAddress(dns, host)) return null;
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return `${domain}'s mail server${hosts.length > 1 ? 's' : ''} ${hosts.join(', ')} ${hosts.length > 1 ? 'do' : 'does'} not exist`;
}

export async function readPdfAttachments(paths = []) {
  if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !path)) throw new Error('Attachment paths must be nonempty strings');
  const attachments = [];
  for (const path of paths) {
    const name = basename(path);
    if (!/\.pdf$/i.test(name) || /[\r\n\0]/.test(name)) throw new Error('Attachments must have PDF filenames without control characters');
    if (attachments.some(attachment => attachment.name === name)) throw new Error(`Duplicate attachment filename: ${name}`);
    const info = await stat(path);
    if (!info.isFile() || info.size === 0 || info.size > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment ${name} must be a regular PDF file of at most 20 MB`);
    const bytes = await readFile(path);
    if (bytes.length > MAX_ATTACHMENT_BYTES || !/^%PDF-\d\.\d/.test(bytes.subarray(0, 8).toString('ascii')) || !bytes.subarray(-1024).toString('ascii').includes('%%EOF')) throw new Error(`Attachment ${name} is not a complete PDF`);
    try {
      const metadata = execFileSync('pdfinfo', ['-'], { input: bytes, encoding: 'utf8', timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'] });
      if (!/^Pages:\s+[1-9]\d*/m.test(metadata) || /^Encrypted:\s+yes/m.test(metadata)) throw new Error('invalid PDF');
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('PDF attachment validation needs pdfinfo (install Poppler)');
      throw new Error(`Attachment ${name} must be a readable, unencrypted PDF with at least one page`);
    }
    attachments.push({ name, type: 'application/pdf', size: bytes.length, bytes });
  }
  return attachments;
}

export function fastmail({ token = process.env.FASTMAIL_JMAP_TOKEN, fetchImpl = globalThis.fetch } = {}) {
  if (!token) throw new Error('FASTMAIL_JMAP_TOKEN is required');
  let context;

  async function request(url, body) {
    const response = await fetchImpl(url, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Fastmail request failed (HTTP ${response.status})`);
    return response.json();
  }

  async function call(session, method, arguments_) {
    const result = await request(session.apiUrl, {
      using: [CORE, MAIL, SUBMISSION],
      methodCalls: [[method, { accountId: session.accountId, ...arguments_ }, 'outreach']],
    });
    const responses = result.methodResponses?.filter(([, , id]) => id === 'outreach') ?? [];
    const response = responses.find(([name]) => name === method) ?? responses.find(([name]) => name === 'error');
    if (!response) throw new Error(`Fastmail returned no ${method} response`);
    if (response[0] === 'error') throw new Error(`Fastmail ${method} failed: ${response[1].type}`);
    if (response[1].accountId !== session.accountId) throw new Error(`Fastmail ${method} returned a different account`);
    if (method === 'EmailSubmission/set') {
      const emailUpdate = responses.find(([name]) => name === 'Email/set');
      return { ...response[1], emailUpdate: emailUpdate?.[1], updateError: responses.find(([name]) => name === 'error')?.[1] };
    }
    return response[1];
  }

  async function discover() {
    if (context) return context;
    const session = await request('https://api.fastmail.com/jmap/session');
    const accountId = session.primaryAccounts?.[MAIL];
    const account = session.accounts?.[accountId];
    if (!accountId || !account) throw new Error('Fastmail session has no primary mail account');
    if (!session.capabilities?.[SUBMISSION] || !account.accountCapabilities?.[SUBMISSION]) throw new Error('Fastmail account lacks mail submission access');
    if (!session.capabilities?.[MAIL] || !account.accountCapabilities?.[MAIL]) throw new Error('Fastmail account lacks mail access');
    if (!session.apiUrl || new URL(session.apiUrl).protocol !== 'https:') throw new Error('Fastmail session has no valid HTTPS API URL');
    const discovered = { apiUrl: session.apiUrl, accountId, downloadUrl: session.downloadUrl, uploadUrl: session.uploadUrl, maxSizeUpload: session.capabilities?.[CORE]?.maxSizeUpload, maxSizeAttachmentsPerEmail: account.accountCapabilities[MAIL].maxSizeAttachmentsPerEmail };
    const identities = await call(discovered, 'Identity/get', {});
    const identity = identities.list?.find((item) => item.email === SENDER.email);
    if (!identity?.id) throw new Error(`Fastmail has no sender identity for ${SENDER.email}`);
    const mailboxes = await call(discovered, 'Mailbox/get', { properties: ['id', 'role'] });
    const draftMailboxId = mailboxes.list?.find((item) => item.role === 'drafts')?.id;
    const sentMailboxId = mailboxes.list?.find((item) => item.role === 'sent')?.id;
    if (!draftMailboxId || !sentMailboxId) throw new Error('Fastmail account needs drafts and sent mailboxes');
    context = { ...discovered, identityId: identity.id, senderEmails: identities.list.map((item) => item.email?.toLowerCase()).filter(Boolean), draftMailboxId, sentMailboxId, maxDelayedSend: account.accountCapabilities[SUBMISSION].maxDelayedSend ?? 0 };
    return context;
  }

  // listUnsubscribe is a call4.me /unsubscribe link; with the one-click header, Gmail and Yahoo show their own unsubscribe button.
  async function createDraft({ to, subject, text, inReplyTo, references, expectedThreadId, attachments = [], listUnsubscribe }) {
    if (!to || !subject || !text?.trim()) throw new Error('Email recipient, subject and body are required');
    const session = await discover();
    const result = await call(session, 'Email/set', {
      create: { draft: {
        mailboxIds: { [session.draftMailboxId]: true },
        keywords: { $draft: true },
        from: [SENDER], to: [{ email: to }], subject,
        ...(inReplyTo ? { inReplyTo, references } : {}),
        htmlBody: [{ partId: 'html', type: 'text/html' }],
        bodyValues: { html: { value: messageHtml(text) } },
        ...(attachments.length ? { attachments } : {}),
        ...(listUnsubscribe ? { 'header:List-Unsubscribe:asURLs': [listUnsubscribe], 'header:List-Unsubscribe-Post:asText': 'List-Unsubscribe=One-Click' } : {}),
      } },
    });
    const id = result.created?.draft?.id;
    if (!id) throw new Error(`Fastmail draft creation failed: ${result.notCreated?.draft?.type ?? 'missing email id'}`);
    if (expectedThreadId && result.created.draft.threadId !== expectedThreadId) throw new Error(`Reply draft ${id} did not join the expected thread; inspect before sending`);
    return { provider: 'fastmail', id };
  }

  async function verifiedDraft({ id, to, expectedText, expectedSubject, expectedReply, expectedAttachments = [] }) {
    if (!id || !to || !expectedText?.trim()) throw new Error('Original draft, recipient and expected body are required');
    const session = await discover();
    const originalResult = await call(session, 'Email/get', {
      ids: [id],
      properties: ['id', 'threadId', 'subject', 'mailboxIds', 'keywords', 'sender', 'from', 'to', 'cc', 'bcc', 'replyTo', 'inReplyTo', 'references', 'hasAttachment', 'attachments', 'htmlBody', 'bodyValues'],
      fetchHTMLBodyValues: true,
    });
    const original = originalResult.list?.find((email) => email.id === id);
    const singleAddress = (addresses, email) => Array.isArray(addresses) && addresses.length === 1 && addresses[0].email?.toLowerCase() === email.toLowerCase();
    const empty = (value) => value == null || (Array.isArray(value) && value.length === 0);
    if (!original || original.keywords?.$draft !== true || Object.keys(original.mailboxIds ?? {}).length !== 1 || original.mailboxIds[session.draftMailboxId] !== true) throw new Error('Original email is not an unsent draft in only the Drafts mailbox');
    if (!singleAddress(original.from, SENDER.email) || !singleAddress(original.to, to) || !empty(original.sender)) throw new Error('Original draft sender or recipient does not match');
    if (['cc', 'bcc', 'replyTo'].some((property) => !empty(original[property]))) throw new Error('Original draft has additional recipients or attachments');
    if (expectedAttachments.length) {
      const actual = original.attachments;
      if (!original.hasAttachment || !Array.isArray(actual) || actual.length !== expectedAttachments.length || expectedAttachments.some((expected, index) => ['blobId', 'name', 'type', 'size', 'disposition'].some(key => actual[index]?.[key] !== expected[key]))) throw new Error('Original draft attachments do not match the approved files');
    } else if (!empty(original.attachments) || original.hasAttachment) throw new Error('Original draft has additional recipients or attachments');
    if (expectedReply) {
      if (original.threadId !== expectedReply.expectedThreadId || ['inReplyTo', 'references'].some((property) => JSON.stringify(original[property]) !== JSON.stringify(expectedReply[property]))) throw new Error('Original draft reply headers or thread do not match the source email');
    } else if (['inReplyTo', 'references'].some((property) => !empty(original[property]))) {
      throw new Error('Original draft has unexpected reply headers');
    }
    const html = original.htmlBody?.length === 1 && original.htmlBody[0].type === 'text/html' ? original.bodyValues?.[original.htmlBody[0].partId] : null;
    if (!html || html.isTruncated || html.isEncodingProblem || html.value !== messageHtml(expectedText)) throw new Error('Original draft body does not match the outreach tracker');
    if (expectedSubject !== undefined && original.subject !== expectedSubject) throw new Error('Original draft subject does not match the approved subject');
    if (typeof originalResult.state !== 'string' || !originalResult.state) throw new Error('Original draft read returned no email state');
    return { session, state: originalResult.state };
  }

  async function replaceDraft({ id, to, subject, text, expectedText }) {
    if (!id || !to || !subject || !text?.trim() || !expectedText?.trim()) throw new Error('Original draft, recipient, subject, new body and expected body are required');
    const { session, state } = await verifiedDraft({ id, to, expectedText });

    const created = await call(session, 'Email/set', {
      ifInState: state,
      create: { draft: {
        mailboxIds: { [session.draftMailboxId]: true }, keywords: { $draft: true },
        from: [SENDER], to: [{ email: to }], subject,
        htmlBody: [{ partId: 'html', type: 'text/html' }],
        bodyValues: { html: { value: messageHtml(text) } },
      } },
    });
    const replacementId = created.created?.draft?.id;
    if (!replacementId) throw new Error(`Fastmail replacement draft creation failed: ${created.notCreated?.draft?.type ?? 'missing email id'}; original draft ${id} was not removed`);
    const replacement = { provider: 'fastmail', id: replacementId, previousId: id, replaced: false };
    try {
      if (typeof created.newState !== 'string' || !created.newState) throw new Error('draft creation returned no email state');
      const removed = await call(session, 'Email/set', { ifInState: created.newState, destroy: [id] });
      if (!removed.destroyed?.includes(id)) throw new Error(removed.notDestroyed?.[id]?.type ?? 'missing destruction confirmation');
      return { ...replacement, replaced: true };
    } catch (error) {
      return { ...replacement, warning: `Replacement draft ${replacementId} exists, but removal of original draft ${id} was not confirmed (${error.message}); inspect both drafts before retrying to avoid duplicates` };
    }
  }

  async function submitDraft(draft) {
    const session = await discover();
    try {
      const result = await call(session, 'EmailSubmission/set', {
        create: { submission: { identityId: session.identityId, emailId: draft.id } },
        onSuccessUpdateEmail: { '#submission': {
          [`mailboxIds/${session.draftMailboxId}`]: null,
          [`mailboxIds/${session.sentMailboxId}`]: true,
          'keywords/$draft': null,
        } },
      });
      const submissionId = result.created?.submission?.id;
      if (!submissionId) throw new Error(result.notCreated?.submission?.type ?? 'missing submission id');
      // Submission already succeeded. A filing error must not invite a duplicate send.
      const filingError = result.emailUpdate?.notUpdated?.[draft.id]?.type ?? result.updateError?.type;
      if (filingError || !Object.hasOwn(result.emailUpdate?.updated ?? {}, draft.id)) {
        return { ...draft, submissionId, warning: `mail submitted, but Sent mailbox update was not confirmed (${filingError ?? 'missing update response'})` };
      }
      return { ...draft, submissionId };
    } catch (error) {
      throw new Error(`Fastmail submission failed for draft ${draft.id}; inspect that draft before retrying: ${error.message}`, { cause: error });
    }
  }

  // Only explicit send commands submit mail. Draft creation and revision never submit it.
  async function send(message) {
    if (message.attachments !== undefined) throw new Error('Supply local attachmentPaths, not provider attachment objects');
    const files = await readPdfAttachments(message.attachmentPaths);
    if (!files.length) return submitDraft(await createDraft(message));
    if (!message.to || !message.subject || !message.text?.trim()) throw new Error('Email recipient, subject and body are required');
    const session = await discover();
    // RFC 8620 section 6.1: authenticated binary POST to the session template.
    if (typeof session.uploadUrl !== 'string' || !session.uploadUrl.includes('{accountId}')) throw new Error('Fastmail session has no upload URL template');
    const uploadUrl = session.uploadUrl.replaceAll('{accountId}', encodeURIComponent(session.accountId));
    if (new URL(uploadUrl).protocol !== 'https:' || /[{}]/.test(uploadUrl)) throw new Error('Fastmail session has an invalid HTTPS upload URL');
    if (Number.isFinite(session.maxSizeUpload) && files.some(file => file.size > session.maxSizeUpload)) throw new Error('Attachment exceeds the provider upload size limit');
    if (Number.isFinite(session.maxSizeAttachmentsPerEmail) && files.reduce((sum, file) => sum + file.size, 0) > session.maxSizeAttachmentsPerEmail) throw new Error('Attachments exceed the provider email size limit');
    const attachments = [];
    for (const file of files) {
      const response = await fetchImpl(uploadUrl, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': file.type },
        body: file.bytes, signal: AbortSignal.timeout(30_000), redirect: 'error',
      });
      if (!response.ok) throw new Error(`Fastmail attachment upload failed for ${file.name} (HTTP ${response.status}); no email submitted`);
      const uploaded = await response.json();
      if (uploaded.accountId !== session.accountId || typeof uploaded.blobId !== 'string' || !uploaded.blobId || uploaded.type !== file.type || uploaded.size !== file.size) throw new Error(`Fastmail attachment upload metadata mismatch for ${file.name}; no email submitted`);
      attachments.push({ blobId: uploaded.blobId, type: file.type, name: file.name, size: file.size, disposition: 'attachment' });
    }
    const draft = await createDraft({ ...message, attachments });
    try {
      await verifiedDraft({ id: draft.id, to: message.to, expectedText: message.text, expectedSubject: message.subject, expectedAttachments: attachments });
    } catch (error) {
      throw new Error(`Fastmail attachment draft ${draft.id} was not submitted; inspect before retrying: ${error.message}`, { cause: error });
    }
    return submitDraft(draft);
  }

  async function sendDraft({ id, to, subject, text }) {
    if (!subject) throw new Error('Approved subject is required');
    await verifiedDraft({ id, to, expectedText: text, expectedSubject: subject });
    return submitDraft({ provider: 'fastmail', id });
  }

  async function submissions(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => typeof id !== 'string' || !id)) throw new Error('Provide 1 to 100 submission ids');
    return call(await discover(), 'EmailSubmission/get', { ids, properties: ['id', 'emailId', 'identityId', 'envelope', 'sendAt', 'undoStatus', 'deliveryStatus'] });
  }

  async function submissionsForEmail(emailId) {
    if (typeof emailId !== 'string' || !emailId) throw new Error('Email id is required');
    const session = await discover();
    const result = await call(session, 'EmailSubmission/query', { filter: { emailIds: [emailId] }, limit: 100, calculateTotal: true });
    if (!Array.isArray(result.ids) || !Number.isInteger(result.total) || result.total !== result.ids.length) throw new Error(`Incomplete submission query for email ${emailId}; inspect before submitting`);
    if (!result.ids.length) return [];
    const fetched = await submissions(result.ids);
    if (fetched.notFound?.length || fetched.list?.length !== result.ids.length || fetched.list.some((item) => item.emailId !== emailId || !result.ids.includes(item.id))) throw new Error(`Incomplete submission read for email ${emailId}; inspect before submitting`);
    return fetched.list;
  }

  /** Call off up to 100 pending scheduled sends at once, then read each back as canceled. */
  async function cancelSubmissions(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => typeof id !== 'string' || !id)) throw new Error('Provide 1 to 100 submission ids');
    const session = await discover();
    const result = await call(session, 'EmailSubmission/set', { update: Object.fromEntries(ids.map((id) => [id, { undoStatus: 'canceled' }])) });
    const failed = ids.filter((id) => !Object.hasOwn(result.updated ?? {}, id));
    if (failed.length) throw new Error(`Cancellation failed for submissions ${failed.join(', ')}: ${result.notUpdated?.[failed[0]]?.type ?? 'missing update confirmation'}`);
    // Fastmail deletes a canceled submission, so it reads back as not found rather than canceled.
    const verified = await submissions(ids);
    const unverified = ids.filter((id) => { const item = verified.list?.find((s) => s.id === id); return item && item.undoStatus !== 'canceled'; });
    if (unverified.length) throw new Error(`Cancellation was not verified for submissions ${unverified.join(', ')}; inspect before submitting again`);
    return ids;
  }

  /** Remove up to 100 emails this tool created, such as the unsent copies of canceled scheduled sends. */
  async function destroyEmails(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => typeof id !== 'string' || !id)) throw new Error('Provide 1 to 100 email ids');
    const result = await call(await discover(), 'Email/set', { destroy: ids });
    const failed = ids.filter((id) => !result.destroyed?.includes(id));
    if (failed.length) throw new Error(`Removal failed for emails ${failed.join(', ')}: ${result.notDestroyed?.[failed[0]]?.type ?? 'missing confirmation'}`);
    return result.destroyed;
  }

  async function scheduleDraft({ id, to, subject, text, sendAt }) {
    if (!subject) throw new Error('Approved subject is required');
    const timestamp = typeof sendAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(sendAt) ? Date.parse(sendAt) : NaN;
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().replace('.000Z', 'Z') !== sendAt || timestamp <= Date.now()) throw new Error('Scheduled time must be a future UTC timestamp with whole seconds');
    const session = await discover();
    const checkDelay = () => {
      const delay = (timestamp - Date.now()) / 1000;
      if (delay <= 0 || !Number.isSafeInteger(session.maxDelayedSend) || session.maxDelayedSend <= 0 || delay > session.maxDelayedSend) throw new Error('Scheduled time is outside the provider delayed send window');
    };
    checkDelay();
    const existing = await submissionsForEmail(id);
    if (existing.some((item) => item.undoStatus !== 'canceled')) throw new Error(`Email ${id} already has an active submission; inspect before scheduling`);
    await verifiedDraft({ id, to, expectedText: text, expectedSubject: subject });
    checkDelay();
    let submissionId;
    try {
      // RFC 8621 sendAt is server set. RFC 4865 HOLDUNTIL requests future release.
      const result = await call(session, 'EmailSubmission/set', {
        create: { submission: {
          identityId: session.identityId, emailId: id,
          envelope: { mailFrom: { email: SENDER.email, parameters: { HOLDUNTIL: sendAt } }, rcptTo: [{ email: to }] },
        } },
        onSuccessUpdateEmail: { '#submission': {
          [`mailboxIds/${session.draftMailboxId}`]: null,
          [`mailboxIds/${session.sentMailboxId}`]: true,
          'keywords/$draft': null,
        } },
      });
      submissionId = result.created?.submission?.id;
      if (!submissionId) throw new Error(result.notCreated?.submission?.type ?? 'missing submission id');
      const verified = (await submissions([submissionId])).list?.find((item) => item.id === submissionId);
      if (verified?.emailId !== id || verified.sendAt !== sendAt || verified.undoStatus !== 'pending') throw new Error('Provider schedule does not match the requested email, time and pending status');
      const filingError = result.emailUpdate?.notUpdated?.[id]?.type ?? result.updateError?.type;
      return {
        provider: 'fastmail', id, submissionId, sendAt: verified.sendAt, undoStatus: verified.undoStatus,
        ...(filingError || !Object.hasOwn(result.emailUpdate?.updated ?? {}, id) ? { warning: `mail scheduled, but Sent mailbox update was not confirmed (${filingError ?? 'missing update response'})` } : {}),
      };
    } catch (cause) {
      const error = new Error(`Fastmail scheduling failed for email ${id}${submissionId ? `, submission ${submissionId}` : ''}; inspect provider submissions before retrying: ${cause.message}`, { cause });
      error.emailId = id;
      if (submissionId) error.submissionId = submissionId;
      throw error;
    }
  }

  async function downloadAttachment({ id, partId, outputPath }) {
    if (![id, partId, outputPath].every(value => typeof value === 'string' && value)) throw new Error('Email id, attachment part id and output path are required');
    const session = await discover();
    const result = await call(session, 'Email/get', { ids: [id], properties: ['id', 'attachments'] });
    const email = result.list?.find(item => item.id === id);
    const matches = email?.attachments?.filter(item => item.partId === partId) ?? [];
    if (matches.length !== 1) throw new Error('Attachment part was not found uniquely in the requested email');
    const attachment = matches[0];
    if (typeof attachment.blobId !== 'string' || !attachment.blobId || typeof attachment.name !== 'string' || !attachment.name || typeof attachment.type !== 'string' || !attachment.type || !Number.isSafeInteger(attachment.size) || attachment.size < 0 || attachment.size > MAX_ATTACHMENT_BYTES) throw new Error('Attachment has invalid metadata or exceeds 20 MB');
    // RFC 8620 section 6.2: expand the authenticated session download template.
    if (typeof session.downloadUrl !== 'string' || !session.downloadUrl.includes('{accountId}') || !session.downloadUrl.includes('{blobId}')) throw new Error('Fastmail session has no download URL template');
    const values = { accountId: session.accountId, blobId: attachment.blobId, name: attachment.name, type: attachment.type };
    const url = session.downloadUrl.replace(/\{(accountId|blobId|name|type)\}/g, (_, key) => encodeURIComponent(values[key]));
    if (new URL(url).protocol !== 'https:' || /[{}]/.test(url)) throw new Error('Fastmail session has an invalid HTTPS download URL');
    const response = await fetchImpl(url, { method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000), redirect: 'error' });
    if (!response.ok) throw new Error(`Fastmail attachment download failed (HTTP ${response.status})`);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > attachment.size) throw new Error('Downloaded attachment size does not match email metadata');
      chunks.push(Buffer.from(chunk));
    }
    if (size !== attachment.size) throw new Error('Downloaded attachment size does not match email metadata');
    // Exclusive creation also refuses existing symlinks. Never overwrite local files.
    await writeFile(outputPath, Buffer.concat(chunks), { flag: 'wx', mode: 0o600 });
    return { provider: 'fastmail', id, partId, name: attachment.name, type: attachment.type, size, outputPath };
  }

  async function replyMessage({ id, to, text }) {
    if (!id || !to || !text?.trim()) throw new Error('Reply source, recipient and body are required');
    const session = await discover();
    const result = await call(session, 'Email/get', { ids: [id], properties: ['id', 'threadId', 'from', 'to', 'cc', 'bcc', 'mailboxIds', 'keywords', 'replyTo', 'subject', 'messageId', 'references'] });
    const original = result.list?.find((email) => email.id === id);
    const fromSelf = original?.from?.length === 1 && session.senderEmails.includes(original.from[0].email?.toLowerCase());
    if (fromSelf && (original.mailboxIds?.[session.sentMailboxId] !== true || original.keywords?.$draft || original.cc?.length || original.bcc?.length)) throw new Error('Follow-up source must be a sent email with no additional recipients');
    const recipients = fromSelf ? original.to : original?.replyTo?.length ? original.replyTo : original?.from;
    if (recipients?.length !== 1 || recipients[0].email?.toLowerCase() !== to.toLowerCase()) throw new Error('Reply source does not match the intended recipient');
    if (!original.messageId?.length || !original.threadId) throw new Error('Reply source has no message id or thread id');
    return { to, text, subject: /^re:/i.test(original.subject) ? original.subject : `Re: ${original.subject}`, inReplyTo: original.messageId, references: [...new Set([...(original.references ?? []), ...original.messageId])], expectedThreadId: original.threadId };
  }

  async function sendReplyDraft({ id, draftId, to, text }) {
    const message = await replyMessage({ id, to, text });
    await verifiedDraft({ id: draftId, to, expectedText: text, expectedSubject: message.subject, expectedReply: message });
    return submitDraft({ provider: 'fastmail', id: draftId });
  }

  return {
    async status() {
      const session = await discover();
      return { provider: 'fastmail', sender: SENDER, accountId: session.accountId, draftMailboxId: session.draftMailboxId, sentMailboxId: session.sentMailboxId, maxDelayedSend: session.maxDelayedSend };
    },
    async search({ filter = {}, position = 0, limit = 100 } = {}) {
      if (!Number.isInteger(position) || position < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Search position must be nonnegative and limit must be 1 to 100');
      const session = await discover();
      return call(session, 'Email/query', { filter, position, limit, sort: [{ property: 'receivedAt', isAscending: false }], calculateTotal: true });
    },
    async read(ids) {
      if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => typeof id !== 'string' || !id)) throw new Error('Provide 1 to 100 email ids');
      const session = await discover();
      return call(session, 'Email/get', {
        ids,
        properties: ['id', 'threadId', 'mailboxIds', 'keywords', 'receivedAt', 'from', 'to', 'cc', 'subject', 'preview', 'inReplyTo', 'references', 'messageId', 'textBody', 'htmlBody', 'bodyValues', 'hasAttachment', 'attachments'],
        fetchTextBodyValues: true, fetchHTMLBodyValues: true,
      });
    },
    /** Mark up to 100 emails read ($seen), changing nothing else about them. */
    async markRead(ids) {
      if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => typeof id !== 'string' || !id)) throw new Error('Provide 1 to 100 email ids');
      const result = await call(await discover(), 'Email/set', { update: Object.fromEntries(ids.map((id) => [id, { 'keywords/$seen': true }])) });
      const failed = ids.filter((id) => !(id in (result.updated ?? {})));
      if (failed.length) throw new Error(`Marking read failed for emails ${failed.join(', ')}: ${result.notUpdated?.[failed[0]]?.type ?? 'missing confirmation'}`);
      return ids;
    },
    downloadAttachment,
    createDraft,
    replaceDraft,
    send,
    sendDraft,
    scheduleDraft,
    submissions,
    submissionsForEmail,
    cancelSubmissions,
    destroyEmails,
    sendReplyDraft,
    replyMessage,
    async reply(message) {
      return send(await replyMessage(message));
    },
  };
}
