import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bouncedSince, fastmail, followupCheck, mailDomainProblem, messageHtml } from '../scripts/outreach-mail.mjs';

const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';
const session = {
  apiUrl: 'https://discovered.example/jmap/api/',
  primaryAccounts: { [MAIL]: 'account' },
  capabilities: { [MAIL]: {}, [SUBMISSION]: {} },
  accounts: { account: { accountCapabilities: { [MAIL]: {}, [SUBMISSION]: {} } } },
};
const methodResult = (name: string, data: object) => ({ methodResponses: [[name, { accountId: 'account', ...data }, 'outreach']] });
const defaults: Record<string, unknown> = {
  'Identity/get': methodResult('Identity/get', { list: [{ id: 'wrong', email: 'other@example.com' }, { id: 'sender', email: 'me@skeptrune.com' }] }),
  'Mailbox/get': methodResult('Mailbox/get', { list: [{ id: 'drafts', role: 'drafts' }, { id: 'sent', role: 'sent' }] }),
  'Email/get': methodResult('Email/get', { list: [{ id: 'incoming', threadId: 'thread', from: [{ email: 'creator@example.com' }], subject: 'Re: hello', messageId: ['parent@example.com'] }] }),
  'Email/set': methodResult('Email/set', { created: { draft: { id: 'draft-email', threadId: 'thread' } } }),
  'EmailSubmission/set': { methodResponses: [
    ['Email/set', { accountId: 'account', updated: { 'draft-email': null } }, 'outreach'],
    ['EmailSubmission/set', { accountId: 'account', created: { submission: { id: 'submission' } } }, 'outreach'],
  ] },
};
const message = { to: 'creator@example.com', subject: 'hello', text: 'hi <creator> & team\nnext line\n\nnick' };

function mock(overrides: Record<string, unknown> = {}, sessionData: unknown = session) {
  const calls: { url: string; body?: any }[] = [];
  const fetchImpl = async (url: string, options: any) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, body });
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    const configured = body ? { ...defaults, ...overrides }[body.methodCalls[0][0]] : sessionData;
    const result = Array.isArray(configured) ? configured.shift() : configured;
    return { ok: true, json: async () => result };
  };
  return { client: fastmail({ token: 'test-token', fetchImpl }), calls };
}

test('draft discovery uses the session API and exact sender, without submitting mail', async () => {
  const { client, calls } = mock();
  assert.deepEqual(await client.createDraft(message), { provider: 'fastmail', id: 'draft-email' });
  assert.equal(calls[0].url, 'https://api.fastmail.com/jmap/session');
  assert.ok(calls.slice(1).every((call) => call.url === session.apiUrl));
  assert.deepEqual(calls.slice(1).map((call) => call.body.methodCalls[0][0]), ['Identity/get', 'Mailbox/get', 'Email/set']);
  const draft = calls.at(-1)!.body.methodCalls[0][1].create.draft;
  assert.deepEqual(draft.from, [{ name: 'Nick Khami', email: 'me@skeptrune.com' }]);
  assert.deepEqual(draft.mailboxIds, { drafts: true });
  assert.deepEqual(draft.keywords, { $draft: true });
  assert.equal(draft.bodyValues.html.value, '<p>hi &lt;creator&gt; &amp; team<br>next line</p>\n<p>nick</p>');
  assert.equal(messageHtml('"quoted"'), '<p>&quot;quoted&quot;</p>');
});

test('lines between ``` fences are one code block, kept as written, between the paragraphs around it', () => {
  const html = messageHtml('prompt here:\n```\nSet up <call4me>.\n\n1. Add the server.\n```\n\n- nick');
  assert.match(html, /^<p>prompt here:<\/p>\n<pre style="white-space: pre-wrap;[^"]*">Set up &lt;call4me&gt;\.\n\n1\. Add the server\.<\/pre>\n<p>- nick<\/p>$/);
});

test('mail search and full body reads preserve mailbox and read state', async () => {
  const email = { id: 'reply', subject: 'Re: hello', bodyValues: { text: { value: 'interested' } } };
  const { client, calls } = mock({
    'Email/query': methodResult('Email/query', { ids: ['reply'], position: 100, total: 101 }),
    'Email/get': methodResult('Email/get', { list: [email], notFound: [] }),
  });
  const filter = { after: '2026-10-01T00:00:00Z', text: 'call4me' };
  assert.equal((await client.search({ filter, position: 100, limit: 10 })).total, 101);
  assert.deepEqual(calls.at(-1)!.body.methodCalls[0][1], { accountId: 'account', filter, position: 100, limit: 10, sort: [{ property: 'receivedAt', isAscending: false }], calculateTotal: true });
  assert.deepEqual((await client.read(['reply'])).list, [email]);
  const read = calls.at(-1)!.body.methodCalls[0][1];
  assert.equal(read.fetchTextBodyValues, true);
  assert.equal(read.fetchHTMLBodyValues, true);
  assert.ok(read.properties.includes('keywords'));
  assert.ok(calls.slice(1).every((call) => !call.body.methodCalls[0][0].endsWith('/set')));
  await assert.rejects(client.search({ position: -1 }), /position/);
  await assert.rejects(client.read([]), /email ids/);
});

test('marking read sets only $seen and reports emails the server did not update', async () => {
  const { client, calls } = mock({ 'Email/set': [
    methodResult('Email/set', { updated: { a: null, b: null } }),
    methodResult('Email/set', { updated: { a: null }, notUpdated: { b: { type: 'notFound' } } }),
  ] });
  assert.deepEqual(await client.markRead(['a', 'b']), ['a', 'b']);
  assert.deepEqual(calls.at(-1)!.body.methodCalls[0][1], { accountId: 'account', update: { a: { 'keywords/$seen': true }, b: { 'keywords/$seen': true } } });
  await assert.rejects(client.markRead(['a', 'b']), /failed for emails b: notFound/);
  await assert.rejects(client.markRead([]), /email ids/);
});

test('replies preserve references and reject recipient or thread mismatches before submitting', async () => {
  const source = { id: 'incoming', threadId: 'thread', from: [{ email: message.to }], subject: 'Re: hello', messageId: ['parent@example.com'], references: ['root@example.com'] };
  const overrides = {
    'Email/get': methodResult('Email/get', { list: [source] }),
    'Email/set': methodResult('Email/set', { created: { draft: { id: 'draft-email', threadId: 'thread' } } }),
  };
  const { client, calls } = mock(overrides);
  assert.equal((await client.reply({ id: 'incoming', to: message.to, text: message.text })).submissionId, 'submission');
  const draft = calls.find((call) => call.body?.methodCalls[0][0] === 'Email/set')!.body.methodCalls[0][1].create.draft;
  assert.equal(draft.subject, 'Re: hello');
  assert.deepEqual(draft.inReplyTo, ['parent@example.com']);
  assert.deepEqual(draft.references, ['root@example.com', 'parent@example.com']);
  const wrongRecipient = mock(overrides);
  await assert.rejects(wrongRecipient.client.reply({ id: 'incoming', to: 'wrong@example.com', text: 'hello' }), /intended recipient/);
  assert.ok(wrongRecipient.calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
  const wrongThread = mock({ ...overrides, 'Email/set': methodResult('Email/set', { created: { draft: { id: 'unsent-draft', threadId: 'wrong-thread' } } }) });
  await assert.rejects(wrongThread.client.reply({ id: 'incoming', to: message.to, text: 'hello' }), /inspect before sending/);
  assert.ok(wrongThread.calls.every((call) => call.body?.methodCalls[0][0] !== 'EmailSubmission/set'));
});

test('follow-ups to sent mail from an authenticated alias preserve recipient and thread', async () => {
  const source = { id: 'outgoing', threadId: 'thread', from: [{ email: 'me@call4.me' }], to: [{ email: message.to }], mailboxIds: { sent: true }, keywords: {}, subject: 'hello', messageId: ['parent@example.com'], references: ['root@example.com'] };
  const identities = methodResult('Identity/get', { list: [{ id: 'sender', email: 'me@skeptrune.com' }, { id: 'alias', email: 'me@call4.me' }] });
  const setup = (changes: object = {}) => mock({ 'Identity/get': identities, 'Email/get': methodResult('Email/get', { list: [{ ...source, ...changes }] }) });
  const { client, calls } = setup();
  assert.equal((await client.reply({ id: source.id, to: message.to, text: message.text })).submissionId, 'submission');
  const draft = calls.find((call) => call.body?.methodCalls[0][0] === 'Email/set')!.body.methodCalls[0][1].create.draft;
  assert.deepEqual(draft.to, [{ email: message.to }]);
  assert.equal(draft.subject, 'Re: hello');
  assert.deepEqual(draft.inReplyTo, source.messageId);
  assert.deepEqual(draft.references, ['root@example.com', 'parent@example.com']);
  for (const changes of [
    { to: [{ email: 'wrong@example.com' }] },
    { to: [{ email: message.to }, { email: 'other@example.com' }] },
    { mailboxIds: { inbox: true } },
    { keywords: { $draft: true } },
    { cc: [{ email: 'other@example.com' }] },
    { bcc: [{ email: 'other@example.com' }] },
    { from: [{ email: 'unknown@example.com' }] },
  ]) {
    const rejected = setup(changes);
    await assert.rejects(rejected.client.reply({ id: source.id, to: message.to, text: message.text }), /intended recipient|sent email/);
    assert.ok(rejected.calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
  }
});

test('authentication, missing sender and wrong account stop before writes', async () => {
  const auth = fastmail({ token: 'test-token', fetchImpl: async () => ({ ok: false, status: 401 }) });
  await assert.rejects(auth.createDraft(message), /HTTP 401/);
  const missing = mock({ 'Identity/get': methodResult('Identity/get', { list: [{ id: 'wrong', email: 'other@example.com' }] }) });
  await assert.rejects(missing.client.createDraft(message), /no sender identity/);
  assert.equal(missing.calls.length, 2);
  const account = mock({}, { ...session, primaryAccounts: {} });
  await assert.rejects(account.client.createDraft(message), /no primary mail account/);
  assert.equal(account.calls.length, 1);
  const mismatch = mock({ 'Identity/get': { methodResponses: [['Identity/get', { accountId: 'other', list: [] }, 'outreach']] } });
  await assert.rejects(mismatch.client.createDraft(message), /different account/);
  assert.equal(mismatch.calls.length, 2);
});

test('provider notCreated and method errors do not retry or claim success', async () => {
  const draft = mock({ 'Email/set': methodResult('Email/set', { notCreated: { draft: { type: 'forbidden' } } }) });
  await assert.rejects(draft.client.createDraft(message), /draft creation failed: forbidden/);
  assert.equal(draft.calls.length, 4);
  const submission = mock({ 'EmailSubmission/set': methodResult('EmailSubmission/set', { notCreated: { submission: { type: 'forbiddenToSend' } } }) });
  await assert.rejects(submission.client.send(message), /draft draft-email; inspect that draft before retrying: forbiddenToSend/);
  assert.equal(submission.calls.length, 5);
  const methodError = mock({ 'Email/set': { methodResponses: [['error', { type: 'serverFail' }, 'outreach']] } });
  await assert.rejects(methodError.client.createDraft(message), /Email\/set failed: serverFail/);
  assert.equal(methodError.calls.length, 4);
});

test('successful submission with a filing error stays successful to prevent a duplicate send', async () => {
  const { client, calls } = mock({ 'EmailSubmission/set': { methodResponses: [
    ['error', { type: 'serverFail' }, 'outreach'],
    ['EmailSubmission/set', { accountId: 'account', created: { submission: { id: 'submission' } } }, 'outreach'],
  ] } });
  const delivered = await client.send(message);
  assert.equal(delivered.submissionId, 'submission');
  assert.match(delivered.warning, /mail submitted, but Sent mailbox update was not confirmed \(serverFail\)/);
  assert.equal(calls.length, 5);
});

const originalDraft = {
  id: 'original-draft', mailboxIds: { drafts: true }, keywords: { $draft: true },
  subject: message.subject,
  from: [{ email: 'me@skeptrune.com' }], to: [{ email: message.to }],
  sender: null, cc: null, bcc: null, replyTo: null, inReplyTo: null, references: null,
  hasAttachment: false, attachments: [], htmlBody: [{ partId: 'html', type: 'text/html' }],
  bodyValues: { html: { value: messageHtml(message.text), isTruncated: false } },
};
const replacementMessage = { ...message, id: originalDraft.id, expectedText: message.text, text: 'updated body\n\nnick' };
const replacementResponses = () => [
  methodResult('Email/set', { created: { draft: { id: 'replacement-draft' } }, newState: 'after-create' }),
  methodResult('Email/set', { destroyed: [originalDraft.id], newState: 'after-destroy' }),
];
const replacementOverrides = (original: object = originalDraft) => ({
  'Email/get': methodResult('Email/get', { state: 'before-create', list: [original] }),
  'Email/set': replacementResponses(),
});

const sendDraftMessage = { ...message, id: originalDraft.id };
const draftSubmissionResponse = {
  methodResponses: [
    ['Email/set', { accountId: 'account', updated: { 'original-draft': null } }, 'outreach'],
    ['EmailSubmission/set', { accountId: 'account', created: { submission: { id: 'submission' } } }, 'outreach'],
  ],
};
const sendDraftOverrides = (original: object = originalDraft) => ({
  'Email/get': methodResult('Email/get', { state: 'original-state', list: [original] }),
  'EmailSubmission/set': draftSubmissionResponse,
});

const sendAt = new Date(Math.floor(Date.now() / 1000 + 3600) * 1000).toISOString().replace('.000Z', 'Z');
const scheduled = { id: 'submission', emailId: originalDraft.id, sendAt, undoStatus: 'pending' };
const scheduleSession = { ...session, accounts: { account: { accountCapabilities: { [MAIL]: {}, [SUBMISSION]: { maxDelayedSend: 86400 } } } } };
const scheduleOverrides = () => ({
  ...sendDraftOverrides(),
  'EmailSubmission/query': methodResult('EmailSubmission/query', { ids: [], total: 0 }),
  'EmailSubmission/get': methodResult('EmailSubmission/get', { list: [scheduled], notFound: [] }),
});
const scheduleMessage = { ...sendDraftMessage, sendAt };

test('native scheduling uses HOLDUNTIL, verifies provider state and files the existing message', async () => {
  const { client, calls } = mock(scheduleOverrides(), scheduleSession);
  assert.equal((await client.status()).maxDelayedSend, 86400);
  assert.deepEqual(await client.scheduleDraft(scheduleMessage), { provider: 'fastmail', id: originalDraft.id, submissionId: 'submission', sendAt, undoStatus: 'pending' });
  const writes = calls.filter((call) => call.body?.methodCalls[0][0].endsWith('/set'));
  assert.equal(writes.length, 1);
  const args = writes[0].body.methodCalls[0][1];
  assert.deepEqual(args.create.submission, {
    identityId: 'sender', emailId: originalDraft.id,
    envelope: { mailFrom: { email: 'me@skeptrune.com', parameters: { HOLDUNTIL: sendAt } }, rcptTo: [{ email: message.to }] },
  });
  assert.deepEqual(args.onSuccessUpdateEmail, { '#submission': { 'mailboxIds/drafts': null, 'mailboxIds/sent': true, 'keywords/$draft': null } });
  assert.deepEqual(calls.at(-1)!.body.methodCalls[0][1].ids, ['submission']);
});

test('scheduling rejects invalid dates, expired times and unsupported or excessive delays before writes', async () => {
  for (const date of ['nonsense', '2026-02-30T15:15:00Z', '2000-01-01T00:00:00Z', '2026-10-08T08:15:00-07:00', new Date(Date.now() + 172800000).toISOString().replace(/\.\d{3}Z$/, 'Z')]) {
    const { client, calls } = mock(scheduleOverrides(), scheduleSession);
    await assert.rejects(client.scheduleDraft({ ...scheduleMessage, sendAt: date }), /Scheduled time/);
    assert.ok(calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
  }
  const unsupported = mock(scheduleOverrides());
  await assert.rejects(unsupported.client.scheduleDraft(scheduleMessage), /delayed send window/);
  assert.ok(unsupported.calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
});

test('scheduling refuses active or uncertain previous submissions and altered drafts before writing', async () => {
  for (const undoStatus of ['pending', 'final', undefined]) {
    const { client, calls } = mock({ ...scheduleOverrides(),
      'EmailSubmission/query': methodResult('EmailSubmission/query', { ids: ['submission'], total: 1 }),
      'EmailSubmission/get': methodResult('EmailSubmission/get', { list: [{ ...scheduled, undoStatus }], notFound: [] }),
    }, scheduleSession);
    await assert.rejects(client.scheduleDraft(scheduleMessage), /already has an active submission/);
    assert.ok(calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
  }
  for (const overrides of [
    { 'EmailSubmission/query': methodResult('EmailSubmission/query', { ids: [], total: 1 }) },
    { 'Email/get': methodResult('Email/get', { state: 'state', list: [{ ...originalDraft, subject: 'changed' }] }) },
  ]) {
    const { client, calls } = mock({ ...scheduleOverrides(), ...overrides }, scheduleSession);
    await assert.rejects(client.scheduleDraft(scheduleMessage));
    assert.ok(calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
  }
});

test('provider schedule mismatches preserve the native id and never retry or fall back to immediate send', async () => {
  for (const providerState of [
    { ...scheduled, sendAt: '2000-01-01T00:00:00Z' },
    { ...scheduled, undoStatus: 'final' },
    { ...scheduled, emailId: 'wrong' },
    null,
  ]) {
    const { client, calls } = mock({ ...scheduleOverrides(), 'EmailSubmission/get': methodResult('EmailSubmission/get', { list: providerState ? [providerState] : [], notFound: providerState ? [] : ['submission'] }) }, scheduleSession);
    await assert.rejects(client.scheduleDraft(scheduleMessage), (error: any) => {
      assert.equal(error.submissionId, 'submission');
      assert.equal(error.emailId, originalDraft.id);
      assert.match(error.message, /inspect provider submissions before retrying/);
      return true;
    });
    assert.equal(calls.filter((call) => call.body?.methodCalls[0][0].endsWith('/set')).length, 1);
  }
});

test('sending an existing draft submits its verified native id without creating another email', async () => {
  const { client, calls } = mock(sendDraftOverrides());
  assert.deepEqual(await client.sendDraft(sendDraftMessage), { provider: 'fastmail', id: 'original-draft', submissionId: 'submission' });
  assert.deepEqual(calls.slice(1).map((call) => call.body.methodCalls[0][0]), ['Identity/get', 'Mailbox/get', 'Email/get', 'EmailSubmission/set']);
  const read = calls[3].body.methodCalls[0][1];
  assert.deepEqual(read.ids, ['original-draft']);
  assert.ok(read.properties.includes('subject'));
  const submission = calls[4].body.methodCalls[0][1];
  assert.deepEqual(submission.create.submission, { identityId: 'sender', emailId: 'original-draft' });
  assert.deepEqual(submission.onSuccessUpdateEmail, { '#submission': {
    'mailboxIds/drafts': null, 'mailboxIds/sent': true, 'keywords/$draft': null,
  } });
  assert.ok(calls.every((call) => call.body?.methodCalls[0][0] !== 'Email/set'));
});

test('existing draft submission refuses sent mail, mismatched content or extra recipients before submitting', async () => {
  const invalid = [
    { ...originalDraft, keywords: {} },
    { ...originalDraft, mailboxIds: { sent: true } },
    { ...originalDraft, mailboxIds: { drafts: true, sent: true } },
    { ...originalDraft, from: [{ email: 'wrong@example.com' }] },
    { ...originalDraft, to: [{ email: 'wrong@example.com' }] },
    { ...originalDraft, to: [...originalDraft.to, { email: 'second@example.com' }] },
    { ...originalDraft, subject: 'edited subject' },
    { ...originalDraft, bodyValues: { html: { value: '<p>edited body</p>' } } },
    { ...originalDraft, hasAttachment: true },
    ...['sender', 'cc', 'bcc', 'replyTo', 'inReplyTo', 'references', 'attachments'].map((property) => ({ ...originalDraft, [property]: ['extra'] })),
  ];
  for (const original of invalid) {
    const { client, calls } = mock(sendDraftOverrides(original));
    await assert.rejects(client.sendDraft(sendDraftMessage));
    assert.ok(calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
  }
});

test('existing draft submission failure is not retried and a filing error retains confirmed submission', async () => {
  const failed = mock({ ...sendDraftOverrides(), 'EmailSubmission/set': methodResult('EmailSubmission/set', { notCreated: { submission: { type: 'forbiddenToSend' } } }) });
  await assert.rejects(failed.client.sendDraft(sendDraftMessage), /original-draft.*inspect.*retrying.*forbiddenToSend/);
  assert.equal(failed.calls.filter((call) => call.body?.methodCalls[0][0] === 'EmailSubmission/set').length, 1);
  assert.ok(failed.calls.every((call) => call.body?.methodCalls[0][0] !== 'Email/set'));
  const filing = mock({ ...sendDraftOverrides(), 'EmailSubmission/set': { methodResponses: [
    ['Email/set', { accountId: 'account', notUpdated: { 'original-draft': { type: 'forbidden' } } }, 'outreach'],
    ['EmailSubmission/set', { accountId: 'account', created: { submission: { id: 'submission' } } }, 'outreach'],
  ] } });
  const sent = await filing.client.sendDraft(sendDraftMessage);
  assert.equal(sent.id, 'original-draft');
  assert.equal(sent.submissionId, 'submission');
  assert.match(sent.warning, /mail submitted.*Sent mailbox update.*forbidden/);
  assert.equal(filing.calls.filter((call) => call.body?.methodCalls[0][0] === 'EmailSubmission/set').length, 1);
});

const replySource = { id: 'incoming', threadId: 'thread', from: [{ email: message.to }], subject: 'Re: hello', messageId: ['parent@example.com'], references: ['root@example.com'] };
const replyDraft = { ...originalDraft, subject: replySource.subject, threadId: 'thread', inReplyTo: replySource.messageId, references: ['root@example.com', 'parent@example.com'] };
const sendReplyDraftMessage = { id: replySource.id, draftId: originalDraft.id, to: message.to, text: message.text };
const replyDraftReads = (draft: object = replyDraft) => [
  methodResult('Email/get', { list: [replySource] }),
  methodResult('Email/get', { state: 'draft-state', list: [draft] }),
];

test('existing reply draft sends its native id after validating its source and thread', async () => {
  const { client, calls } = mock({ 'Email/get': replyDraftReads(), 'EmailSubmission/set': draftSubmissionResponse });
  assert.equal((await client.sendReplyDraft(sendReplyDraftMessage)).submissionId, 'submission');
  assert.deepEqual(calls.at(-1)!.body.methodCalls[0][1].create.submission, { identityId: 'sender', emailId: originalDraft.id });
  assert.ok(calls.every((call) => call.body?.methodCalls[0][0] !== 'Email/set'));
  assert.equal(calls.filter((call) => call.body?.methodCalls[0][0] === 'EmailSubmission/set').length, 1);
});

test('reply draft sending rejects changed content, recipients, thread and parent headers before writes', async () => {
  const invalid = [
    { ...replyDraft, threadId: 'wrong-thread' },
    { ...replyDraft, inReplyTo: ['wrong-parent@example.com'] },
    { ...replyDraft, references: ['unexpected@example.com'] },
    { ...replyDraft, inReplyTo: null },
    { ...replyDraft, subject: 'changed subject' },
    { ...replyDraft, keywords: {} },
    { ...replyDraft, to: [{ email: 'wrong@example.com' }] },
    { ...replyDraft, cc: [{ email: 'extra@example.com' }] },
    { ...replyDraft, bodyValues: { html: { value: '<p>changed</p>' } } },
  ];
  for (const draft of invalid) {
    const { client, calls } = mock({ 'Email/get': replyDraftReads(draft) });
    await assert.rejects(client.sendReplyDraft(sendReplyDraftMessage));
    assert.ok(calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
  }
  const wrongSource = mock({ 'Email/get': replyDraftReads() });
  await assert.rejects(wrongSource.client.sendReplyDraft({ ...sendReplyDraftMessage, to: 'wrong@example.com' }), /intended recipient/);
  assert.ok(wrongSource.calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
});

test('draft replacement verifies the original and guards both native mutations without submitting', async () => {
  const { client, calls } = mock(replacementOverrides());
  assert.deepEqual(await client.replaceDraft(replacementMessage), { provider: 'fastmail', id: 'replacement-draft', previousId: 'original-draft', replaced: true });
  const methods = calls.slice(1).map((call) => call.body.methodCalls[0][0]);
  assert.deepEqual(methods, ['Identity/get', 'Mailbox/get', 'Email/get', 'Email/set', 'Email/set']);
  const read = calls[3].body.methodCalls[0][1];
  assert.deepEqual(read.ids, ['original-draft']);
  assert.equal(read.fetchHTMLBodyValues, true);
  const create = calls[4].body.methodCalls[0][1];
  assert.equal(create.ifInState, 'before-create');
  assert.deepEqual(create.create.draft.mailboxIds, { drafts: true });
  assert.deepEqual(create.create.draft.keywords, { $draft: true });
  assert.deepEqual(create.create.draft.from, [{ name: 'Nick Khami', email: 'me@skeptrune.com' }]);
  assert.deepEqual(create.create.draft.to, [{ email: message.to }]);
  assert.equal(create.create.draft.bodyValues.html.value, messageHtml(replacementMessage.text));
  assert.equal(create.destroy, undefined);
  assert.deepEqual(calls[5].body.methodCalls[0][1], { accountId: 'account', ifInState: 'after-create', destroy: ['original-draft'] });
});

test('edited, sent or mismatched original drafts stop before any writes', async () => {
  const invalid = [
    { ...originalDraft, keywords: {} },
    { ...originalDraft, mailboxIds: { sent: true } },
    { ...originalDraft, mailboxIds: { drafts: true, sent: true } },
    { ...originalDraft, from: [{ email: 'wrong@example.com' }] },
    { ...originalDraft, sender: [{ email: 'wrong@example.com' }] },
    { ...originalDraft, to: [{ email: 'wrong@example.com' }] },
    { ...originalDraft, to: [...originalDraft.to, { email: 'second@example.com' }] },
    ...['cc', 'bcc', 'replyTo', 'inReplyTo', 'references', 'attachments'].map((property) => ({ ...originalDraft, [property]: ['extra'] })),
    { ...originalDraft, hasAttachment: true },
    { ...originalDraft, bodyValues: { html: { value: '<p>edited in Fastmail</p>' } } },
    { ...originalDraft, bodyValues: { html: { value: messageHtml(message.text), isTruncated: true } } },
    { ...originalDraft, htmlBody: [] },
  ];
  for (const original of invalid) {
    const { client, calls } = mock(replacementOverrides(original));
    await assert.rejects(client.replaceDraft(replacementMessage), /Original/);
    assert.ok(calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
  }
  for (const response of [{ state: 'before-create', list: [], notFound: [originalDraft.id] }, { list: [originalDraft] }]) {
    const { client, calls } = mock({ ...replacementOverrides(), 'Email/get': methodResult('Email/get', response) });
    await assert.rejects(client.replaceDraft(replacementMessage), /Original/);
    assert.ok(calls.every((call) => !call.body?.methodCalls[0][0].endsWith('/set')));
  }
});

test('replacement creation failure and concurrent edits preserve the original without retrying', async () => {
  for (const response of [
    methodResult('Email/set', { notCreated: { draft: { type: 'forbidden' } } }),
    { methodResponses: [['error', { type: 'stateMismatch' }, 'outreach']] },
  ]) {
    const { client, calls } = mock({ ...replacementOverrides(), 'Email/set': response });
    await assert.rejects(client.replaceDraft(replacementMessage), /forbidden|stateMismatch/);
    const writes = calls.filter((call) => call.body?.methodCalls[0][0].endsWith('/set'));
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.methodCalls[0][1].destroy, undefined);
  }
});

test('partial replacement returns the created draft id and inspection warning without retries', async () => {
  for (const response of [
    methodResult('Email/set', { notDestroyed: { [originalDraft.id]: { type: 'forbidden' } } }),
    { methodResponses: [['error', { type: 'stateMismatch' }, 'outreach']] },
  ]) {
    const responses = replacementResponses();
    responses[1] = response;
    const { client, calls } = mock({ ...replacementOverrides(), 'Email/set': responses });
    const result = await client.replaceDraft(replacementMessage);
    assert.equal(result.id, 'replacement-draft');
    assert.equal(result.replaced, false);
    assert.match(result.warning, /inspect both drafts before retrying to avoid duplicates/);
    assert.equal(calls.length, 6);
    assert.ok(calls.every((call) => call.body?.methodCalls[0][0] !== 'EmailSubmission/set'));
  }
  const { client, calls } = mock({ ...replacementOverrides(), 'Email/set': methodResult('Email/set', { created: { draft: { id: 'replacement-draft' } } }) });
  assert.match((await client.replaceDraft(replacementMessage)).warning, /no email state/);
  assert.equal(calls.length, 5);
});

test('follow-ups stop on a bounce or a company reply, skip out-of-office, and reply to the last email sent', async () => {
  const fake = (found: (conditions: any[]) => string[], emails: Record<string, object> = {}) => ({
    queries: [] as any[][],
    async search({ filter }: any) { this.queries.push(filter.conditions); return { ids: found(filter.conditions) }; },
    async read(ids: string[]) { return { list: ids.map((id) => ({ id, ...emails[id] })) }; },
  });
  const person = { email: 'Kamola@Dealer.example', sentAt: Date.parse('2026-11-30T21:20:00Z') };
  const has = (conditions: any[], key: string, value: string) => conditions.some((c) => c[key] === value || c.conditions?.some((d: any) => d[key] === value));

  const bounced = await followupCheck(fake((c) => (has(c, 'from', 'mailer-daemon') ? ['bounce'] : [])), person);
  assert.deepEqual(bounced, { stop: 'bounced', emailIds: ['bounce'] });

  const colleague = fake((c) => (has(c, 'from', '@dealer.example') ? ['reply'] : []), { reply: { from: [{ email: 'boss@dealer.example' }], subject: 'Re: hi' } });
  assert.deepEqual(await followupCheck(colleague, person), { stop: 'replied', emailIds: ['reply'] });
  assert.equal(colleague.queries[0][0].after, '2026-11-30T21:19:00Z');

  const away = fake((c) => (has(c, 'from', '@dealer.example') ? ['ooo'] : has(c, 'to', 'kamola@dealer.example') ? ['latest', 'first'] : []),
    { ooo: { from: [{ email: 'kamola@dealer.example' }], subject: 'Automatic reply: hi' } });
  assert.deepEqual(await followupCheck(away, person), { stop: null, lastSentId: 'latest', autoReplies: 1 });

  const webmail = fake((c) => (has(c, 'to', 'kamola@gmail.com') ? ['latest'] : []));
  await followupCheck(webmail, { ...person, email: 'kamola@gmail.com' });
  assert.ok(webmail.queries.some((c) => has(c, 'from', 'kamola@gmail.com')) && !webmail.queries.some((c) => has(c, 'from', '@gmail.com')));

  await assert.rejects(followupCheck(fake(() => []), person), /No email from me@skeptrune.com to kamola@dealer.example/);
});

test('a wave stops only for bounces that name its own addresses, searched once when nothing bounced', async () => {
  const searches: any[][] = [];
  const client = (bounceText: string[]) => ({
    async search({ filter }: any) {
      searches.push(filter.conditions);
      const text = filter.conditions.find((c: any) => c.text)?.text;
      return { ids: bounceText.length && (!text || bounceText.includes(text)) ? ['bounce'] : [] };
    },
  });
  const since = Date.parse('2026-11-30T22:40:00Z');
  assert.deepEqual(await bouncedSince(client([]), ['a@x.example', 'b@y.example'], since), []);
  assert.equal(searches.length, 1);
  assert.equal(searches[0][0].after, '2026-11-30T22:39:00Z');
  assert.ok(searches[0][1].conditions.some((c: any) => c.from === 'mailer-daemon'));

  assert.deepEqual(await bouncedSince(client(['b@y.example']), ['a@x.example', 'B@y.example'], since), ['B@y.example']);
  assert.deepEqual(await bouncedSince(client(['someone@else.example']), ['a@x.example'], since), []);
});

test('an address whose domain or mail servers do not exist is caught before it bounces; a DNS failure is not', async () => {
  // host -> its records; 'nx' is a name that does not exist, a string code is a lookup that got no answer.
  const zone: Record<string, 'nx' | string | { mx?: { exchange: string; priority: number }[]; a?: string[]; aaaa?: string[] }> = {
    'good.test': { mx: [{ exchange: 'mx.good.test', priority: 10 }] }, 'mx.good.test': { a: ['192.0.2.1'] },
    'backup.test': { mx: [{ exchange: 'alive.backup.test', priority: 20 }, { exchange: 'dead.backup.test', priority: 10 }] },
    'dead.backup.test': 'nx', 'alive.backup.test': { aaaa: ['2001:db8::1'] },
    'gone.test': { mx: [{ exchange: 'gone-test.mail.protection.outlook.com', priority: 0 }] }, 'gone-test.mail.protection.outlook.com': 'nx',
    'nowhere.test': 'nx',
    'bare.test': { a: ['192.0.2.2'] },
    'parked.test': {},
    'nullmx.test': { mx: [{ exchange: '', priority: 0 }] },
    'flaky.test': 'ETIMEOUT',
    'half.test': { mx: [{ exchange: 'slow.half.test', priority: 10 }, { exchange: 'dead.half.test', priority: 20 }] }, 'slow.half.test': 'ESERVFAIL', 'dead.half.test': 'nx',
    'mixed.test': { mx: [{ exchange: 'slow.mixed.test', priority: 10 }, { exchange: 'mx.good.test', priority: 20 }] }, 'slow.mixed.test': 'ESERVFAIL',
  };
  const lookups: string[] = [];
  const lookup = (kind: 'mx' | 'a' | 'aaaa') => async (host: string) => {
    lookups.push(`${kind} ${host}`);
    const entry = zone[host];
    const fail = (code: string) => Promise.reject(Object.assign(new Error(`query ${code} ${host}`), { code }));
    if (entry === undefined || entry === 'nx') return fail('ENOTFOUND');
    if (typeof entry === 'string') return fail(entry);
    return entry[kind] ?? fail('ENODATA');
  };
  const dns = { resolveMx: lookup('mx'), resolve4: lookup('a'), resolve6: lookup('aaaa') };

  assert.equal(await mailDomainProblem(' Ana@Good.Test ', dns), null);
  assert.equal(await mailDomainProblem('ana@backup.test', dns), null);
  assert.ok(lookups.indexOf('a dead.backup.test') < lookups.indexOf('a alive.backup.test'), 'MX hosts are tried in priority order');
  assert.equal(await mailDomainProblem('ana@bare.test', dns), null, 'a domain with no MX gets mail at its own address');
  assert.equal(await mailDomainProblem('ana@mixed.test', dns), null, 'one mail server that answers is enough');

  assert.equal(await mailDomainProblem('ana@gone.test', dns), "gone.test's mail server gone-test.mail.protection.outlook.com does not exist");
  assert.equal(await mailDomainProblem('ana@nowhere.test', dns), 'nowhere.test does not exist');
  assert.equal(await mailDomainProblem('ana@parked.test', dns), 'parked.test has no mail server');
  assert.equal(await mailDomainProblem('ana@nullmx.test', dns), 'nullmx.test accepts no mail');
  assert.equal(await mailDomainProblem('ana', dns), 'the address has no domain');

  await assert.rejects(mailDomainProblem('ana@flaky.test', dns), /flaky\.test.*ETIMEOUT/);
  await assert.rejects(mailDomainProblem('ana@half.test', dns), /slow\.half\.test.*ESERVFAIL/);
});
