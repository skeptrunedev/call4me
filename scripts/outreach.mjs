#!/usr/bin/env node
/**
 * Track creator, press and B2B prospect outreach in the outreach table.
 *
 *   npm run outreach -- import <file.json>            add people (skips names already there); an email whose
 *                                                      domain DNS shows can't take mail goes in their notes,
 *                                                      not their email, so it can't bounce and stop a wave
 *   npm run outreach -- list [status] [x|email|other] [--json] who is where, by the channel to use
 *   npm run outreach -- show <id>                      one person, with their message
 *   npm run outreach -- draft <id> <message file>      save the message to send
 *   npm run outreach -- sent <id> [x|email|other]      mark sent (defaults to their channel)
 *   npm run outreach -- status <id> <status> [note]    replied, won, declined, ...
 *   npm run outreach -- set <id> <email|other_contact|x_handle> <value>  fill in a contact we found later
 *                                                      (refuses an email whose domain can't take mail)
 *   npm run outreach -- email <id> <subject> [body file] [--dry-run]
 *                                                      email them from me@skeptrune.com and mark sent;
 *                                                      Fastmail when configured, otherwise gws-gmail;
 *                                                      body defaults to their
 *                                                      message, blank lines separate paragraphs; someone
 *                                                      who already replied or was won keeps that status
 *   npm run outreach -- email-draft <id> <subject> [body file] [--dry-run]
 *                                                      create a Fastmail draft without sending
 *   npm run outreach -- email-draft-update <person id> <old draft id> <subject> <body file> [--dry-run]
 *                                                      replace a verified unsent Fastmail draft without sending
 *   npm run outreach -- email-send-draft <person id> <draft id> <subject> [--dry-run]
 *                                                      send the exact existing draft after verifying its body
 *   npm run outreach -- mail-status                   verify Fastmail account and sender (read only)
 *   npm run outreach -- mail-search '<query JSON>'    read only JMAP Email/query arguments: filter, position, limit
 *   npm run outreach -- mail-read <id> [id ...]        fetch email bodies without changing read state
 *   npm run outreach -- mail-mark-read <id> [id ...]   mark emails read in Fastmail, nothing else changes
 *   npm run outreach -- mail-attachment <email id> <part id> <output path>  download to a new private file
 *   npm run outreach -- mail-send <email> <message file> [--attach <file.pdf> ...] [--dry-run]
 *                                                      send a file starting with Subject: and a blank line;
 *                                                      preserves Markdown HTTP links, no outreach tracker entry
 *   npm run outreach -- email-reply <person id> <email id> <body file> [--to <email>] [--dry-run]
 *                                                      reply in the existing Fastmail thread; --to when someone
 *                                                      else answered for the tracked address (a group's)
 *   npm run outreach -- mail-reply <email> <email id> <body file> [--dry-run]
 *                                                      reply without adding a person to the outreach tracker
 *   npm run outreach -- followup <person id> <body file> [--dry-run]
 *                                                      reply in the thread of the last email we sent them, unless a
 *                                                      bounce named them or anyone at their company wrote back since
 *                                                      the first send (out-of-office doesn't count): then mark them
 *                                                      no_contact or replied, send nothing and exit 3, so a daily
 *                                                      follow-up timer stops by itself
 *   npm run outreach -- wave <plan.json> [--cap N] [--dry-run]
 *                                                      email a list of [{ id, subject, body, again? }] in order through
 *                                                      Fastmail, 3 to 5 minutes apart. Before each send and 4 minutes
 *                                                      after the last, a bounce naming anyone in the list since the wave
 *                                                      began stops it and marks them no_contact; it also stops once the
 *                                                      tracker shows N first emails (default 30) sent today, Pacific.
 *                                                      Someone already emailed needs "again": true (a new pitch).
 *                                                      A row with "followup": true (no subject) replies in the thread
 *                                                      of the last email we sent them, as `followup` does, and is
 *                                                      skipped if their company replied or their address bounced
 *   npm run outreach -- email-send-reply-draft <person id> <email id> <draft id> <body file> [--dry-run]
 *   npm run outreach -- mail-send-reply-draft <email> <email id> <draft id> <body file> [--dry-run]
 *                                                      send the exact approved draft in its existing thread
 *
 * Add --local to any command to use the local D1. A read D1 doesn't answer is tried again (outreach-d1.mjs).
 * The channel is the first contact we have:
 * X, then email, then other_contact.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { outreachD1 } from './outreach-d1.mjs';
import { bouncedSince, fastmail, followupCheck, mailDomainProblem, messageHtml, parseMessage, readPdfAttachments, statusAfterDraft } from './outreach-mail.mjs';

const STATUSES = ['new', 'drafted', 'sent', 'replied', 'won', 'declined', 'no_contact'];
const CHANNELS = ['x', 'email', 'other'];

const args = process.argv.slice(2);
const where = args.includes('--local') ? '--local' : '--remote';
const dryRun = args.includes('--dry-run');
const json = args.includes('--json');
const [command, ...rest] = args.filter((a) => !['--local', '--dry-run', '--json'].includes(a));
if (command !== 'mail-send' && rest.includes('--attach')) fail('--attach is supported only for mail-send');

/** A call4me key in a sent body (an install prompt carrying one) stays out of the tracker's notes, which are no place for a secret. */
const withoutKeys = (text) => text.replace(/cb_live_[a-z0-9]+/g, 'cb_live_…');
const sql = (v) => (v === null || v === undefined || v === '' ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const d1 = outreachD1({ where });
const channelOf = (p) => (p.x_handle ? 'x' : p.email ? 'email' : p.other_contact ? 'other' : null);
const contactOf = (p) => ({ x: `x.com/${p.x_handle}`, email: p.email, other: p.other_contact })[channelOf(p)] ?? '-';
function fail(message) {
  console.error(message);
  process.exit(1);
}
function one(id) {
  const [row] = d1.read(`SELECT * FROM outreach WHERE id = ${sql(id)}`);
  return row ?? fail(`no outreach row ${id}`);
}
/** Mark a first email (or a new pitch) as sent. Someone who already replied or was won keeps that status. */
function recordEmailed(p, delivery, detail = '') {
  const now = Date.now();
  const notes = [p.notes, `${new Date(now).toISOString().slice(0, 10)}: emailed ${p.email}, ${delivery.provider} id ${delivery.id}${delivery.submissionId ? `, submission id ${delivery.submissionId}` : ''}${detail}${delivery.warning ? `; ${delivery.warning}` : ''}`].filter(Boolean).join('\n');
  const status = ['replied', 'won'].includes(p.status) ? p.status : 'sent';
  d1.write(`UPDATE outreach SET status = ${sql(status)}, sent_via = 'email', sent_at = ${now}, notes = ${sql(notes)}, updated_at = ${now} WHERE id = ${sql(p.id)}`);
}
/**
 * Reply in the thread of the last email we sent p, unless a bounce named them or anyone at their company
 * wrote back since the first send: then mark them no_contact or replied and return the stop instead.
 * With --dry-run it changes nothing and returns the reply it would send.
 */
async function followUp(client, p, text) {
  const check = await followupCheck(client, { email: p.email, sentAt: p.sent_at });
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  if (check.stop) {
    const status = check.stop === 'replied' ? 'replied' : 'no_contact';
    if (!dryRun) {
      const notes = [p.notes, `${day}: follow-ups stopped, ${check.stop} (fastmail ${check.emailIds.join(', ')})`].join('\n');
      d1.write(`UPDATE outreach SET status = ${sql(status)}, notes = ${sql(notes)}, updated_at = ${now}${status === 'replied' ? `, replied_at = ${now}` : ''} WHERE id = ${sql(p.id)}`);
    }
    return { stop: check.stop, emailIds: check.emailIds };
  }
  const message = { id: check.lastSentId, to: p.email, text };
  if (dryRun) return { preview: await client.replyMessage(message) };
  const delivery = await client.reply(message);
  const notes = [p.notes, `${day}: followed up on ${check.lastSentId}, fastmail id ${delivery.id}, submission id ${delivery.submissionId}; body: ${withoutKeys(text)}${delivery.warning ? `; ${delivery.warning}` : ''}`].join('\n');
  d1.write(`UPDATE outreach SET notes = ${sql(notes)}, updated_at = ${now} WHERE id = ${sql(p.id)}`);
  return { delivery };
}
/** Midnight in Pacific time today, as epoch ms. */
function pacificMidnight(now = new Date()) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(now);
  const [, sign, hours] = /GMT([+-])(\d+)/.exec(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', timeZoneName: 'shortOffset' }).format(now));
  return Date.parse(`${day}T00:00:00${sign}${hours.padStart(2, '0')}:00`);
}

if (command === 'import') {
  const people = JSON.parse(readFileSync(rest[0] ?? fail('usage: import <file.json>'), 'utf8'));
  const existing = new Set(d1.read('SELECT name, kind FROM outreach').map((r) => `${r.kind}:${r.name}`));
  const fresh = people.filter((p) => {
    if (!p.name || !['creator', 'press', 'prospect'].includes(p.kind)) fail(`bad row: ${JSON.stringify(p)}`);
    return !existing.has(`${p.kind}:${p.name}`);
  });
  // An email whose domain DNS shows can't take mail would only bounce and stop a wave, so it's kept in
  // the notes instead of as their email. Every lookup runs before any write: one that gets no answer
  // stops the import with nothing added.
  const now = Date.now();
  const deadMail = new Map(); // person -> why their email can't get mail
  try {
    for (const p of fresh.filter((p) => p.email)) {
      const problem = await mailDomainProblem(p.email);
      if (problem) deadMail.set(p, problem);
    }
  } catch (error) {
    fail(`${error.message}; nothing imported`);
  }
  for (const p of fresh) {
    const handle = p.x_handle?.replace(/^@/, '') || null;
    const problem = deadMail.get(p);
    const email = problem ? null : p.email;
    const notes = [p.notes, problem && `${new Date(now).toISOString().slice(0, 10)}: ${p.email} can't get mail, ${problem}`].filter(Boolean).join('\n');
    const status = channelOf({ ...p, x_handle: handle, email }) ? 'new' : 'no_contact';
    d1.write(
      `INSERT INTO outreach (id, name, kind, platform, audience, profile_url, x_handle, email, other_contact, notes, status, created_at, updated_at)
       VALUES (${sql(randomUUID().replace(/-/g, '').slice(0, 12))}, ${sql(p.name)}, ${sql(p.kind)}, ${sql(p.platform)}, ${sql(p.audience)},
               ${sql(p.profile_url)}, ${sql(handle)}, ${sql(email)}, ${sql(p.other_contact)}, ${sql(notes)}, ${sql(status)}, ${now}, ${now})`,
    );
    if (problem) console.log(`NO MAIL ${p.name} <${p.email}>: ${problem}`);
  }
  console.log(`added ${fresh.length}${deadMail.size ? ` (${deadMail.size} without their email, which can't get mail)` : ''}, skipped ${people.length - fresh.length} already there`);
} else if (command === 'list') {
  const status = rest.find((a) => STATUSES.includes(a));
  const channel = rest.find((a) => CHANNELS.includes(a));
  const rows = d1.read(`SELECT * FROM outreach ${status ? `WHERE status = ${sql(status)}` : ''} ORDER BY kind, status, name`).filter((p) => !channel || channelOf(p) === channel);
  if (json) console.log(JSON.stringify(rows, null, 2));
  else {
    for (const p of rows) console.log([p.id, p.status.padEnd(10), (channelOf(p) ?? '-').padEnd(5), p.kind.padEnd(7), p.name.slice(0, 32).padEnd(32), contactOf(p)].join('  '));
    console.log(`${rows.length} people`);
  }
} else if (command === 'show') {
  const p = one(rest[0]);
  console.log({ ...p, channel: channelOf(p) });
} else if (command === 'draft') {
  const [id, file] = rest;
  if (!file) fail('usage: draft <id> <message file>');
  one(id);
  d1.write(`UPDATE outreach SET message = ${sql(readFileSync(file, 'utf8').trim())}, status = 'drafted', updated_at = ${Date.now()} WHERE id = ${sql(id)}`);
  console.log(`drafted ${id}`);
} else if (command === 'sent') {
  const p = one(rest[0]);
  const via = rest[1] ?? channelOf(p);
  if (!CHANNELS.includes(via)) fail('usage: sent <id> [x|email|other]');
  const now = Date.now();
  d1.write(`UPDATE outreach SET status = 'sent', sent_via = ${sql(via)}, sent_at = ${now}, updated_at = ${now} WHERE id = ${sql(p.id)}`);
  console.log(`marked ${p.name} sent via ${via}`);
} else if (command === 'status') {
  const [id, status, ...note] = rest;
  if (!STATUSES.includes(status)) fail(`status must be one of ${STATUSES.join(', ')}`);
  const p = one(id);
  const now = Date.now();
  const notes = note.length ? [p.notes, `${new Date(now).toISOString().slice(0, 10)}: ${note.join(' ')}`].filter(Boolean).join('\n') : p.notes;
  d1.write(`UPDATE outreach SET status = ${sql(status)}, notes = ${sql(notes)}, updated_at = ${now}${status === 'replied' ? `, replied_at = ${now}` : ''} WHERE id = ${sql(id)}`);
  console.log(`${p.name}: ${status}`);
} else if (command === 'set') {
  const [id, field, value] = rest;
  if (!['email', 'other_contact', 'x_handle'].includes(field) || !value) fail('usage: set <id> <email|other_contact|x_handle> <value>');
  const p = one(id);
  if (field === 'email') {
    let problem;
    try {
      problem = await mailDomainProblem(value);
    } catch (error) {
      fail(error.message);
    }
    if (problem) fail(`${value} can't get mail: ${problem}`);
  }
  d1.write(`UPDATE outreach SET ${field} = ${sql(value)}, updated_at = ${Date.now()} WHERE id = ${sql(id)}`);
  console.log(`${p.name}: ${field} = ${value}`);
} else if (command === 'mail-send') {
  const [to, file, ...options] = rest;
  if (!to || !file || options.length % 2 || options.some((value, index) => index % 2 === 0 ? value !== '--attach' : !value || value.startsWith('--')) || !/^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/.test(to)) fail('usage: mail-send <email> <message file> [--attach <file.pdf> ...] [--dry-run]');
  const attachmentPaths = options.filter((_, index) => index % 2 === 1);
  const message = { to, ...parseMessage(readFileSync(file, 'utf8')), ...(attachmentPaths.length ? { attachmentPaths } : {}) };
  if (dryRun) {
    try {
      const attachments = (await readPdfAttachments(attachmentPaths)).map(({ name, type, size }) => ({ name, type, size }));
      console.log(JSON.stringify({ ...message, html: messageHtml(message.text), ...(attachments.length ? { attachments } : {}) }, null, 2));
    } catch (error) { fail(error.message); }
  } else {
    try {
      console.log(JSON.stringify(await fastmail().send(message), null, 2));
    } catch (error) {
      fail(error.message);
    }
  }
} else if (command === 'mail-attachment') {
  if (rest.length !== 3 || dryRun) fail('usage: mail-attachment <email id> <part id> <output path>');
  try {
    console.log(JSON.stringify(await fastmail().downloadAttachment({ id: rest[0], partId: rest[1], outputPath: rest[2] }), null, 2));
  } catch (error) { fail(error.message); }
} else if (['mail-status', 'mail-search', 'mail-read', 'mail-mark-read'].includes(command)) {
  if (command === 'mail-mark-read' && (!rest.length || dryRun)) fail('usage: mail-mark-read <email id> [email id ...]');
  try {
    const client = fastmail();
    const result = command === 'mail-status' ? await client.status()
      : command === 'mail-search' ? await client.search(rest[0] ? JSON.parse(rest[0]) : {})
      : command === 'mail-mark-read' ? { markedRead: await client.markRead(rest) }
      : await client.read(rest);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    fail(error.message);
  }
} else if (['email-reply', 'mail-reply', 'email-send-reply-draft', 'mail-send-reply-draft'].includes(command)) {
  const sendingDraft = command.endsWith('send-reply-draft');
  const tracked = command.startsWith('email-');
  // Someone answering for the tracked address (one of the people behind a group's) gets the reply alone.
  const toAt = rest.indexOf('--to');
  const replyTo = toAt === -1 ? null : rest.splice(toAt, 2)[1];
  if (toAt !== -1 && (!tracked || !replyTo?.includes('@'))) fail('--to <email> is for email-reply and email-send-reply-draft');
  const [id, emailId] = rest;
  const draftId = sendingDraft ? rest[2] : undefined;
  const file = rest[sendingDraft ? 3 : 2];
  if (!id || !emailId || !file || (sendingDraft && !draftId)) fail(`usage: ${command} <${tracked ? 'person id' : 'email'}> <email id> ${sendingDraft ? '<draft id> ' : ''}<body file> [--dry-run]`);
  const p = tracked ? one(id) : { email: id };
  const text = readFileSync(file, 'utf8').trim();
  const client = fastmail();
  let delivery;
  try {
    const message = { id: emailId, to: replyTo ?? p.email, text };
    if (dryRun) {
      console.log(JSON.stringify({ ...await client.replyMessage(message), ...(draftId ? { draftId } : {}) }, null, 2));
      process.exit(0);
    }
    delivery = sendingDraft ? await client.sendReplyDraft({ ...message, draftId }) : await client.reply(message);
  } catch (error) {
    fail(error.message);
  }
  // A follow up preserves the original message and first contact timestamps.
  if (tracked) {
    const now = Date.now();
    const notes = [p.notes, `${new Date(now).toISOString().slice(0, 10)}: replied to ${emailId}${replyTo ? ` (to ${replyTo})` : ''}, fastmail id ${delivery.id}, submission id ${delivery.submissionId}; body: ${withoutKeys(text)}${delivery.warning ? `; ${delivery.warning}` : ''}`].filter(Boolean).join('\n');
    d1.write(`UPDATE outreach SET notes = ${sql(notes)}, updated_at = ${now} WHERE id = ${sql(p.id)}`);
  }
  console.log(JSON.stringify(delivery, null, 2));
} else if (command === 'followup') {
  const [id, file] = rest;
  if (!id || !file) fail('usage: followup <person id> <body file> [--dry-run]');
  const p = one(id);
  const text = readFileSync(file, 'utf8').trim();
  if (p.status !== 'sent' || !p.email || !p.sent_at) {
    console.log(`${p.name} is ${p.status}${p.email ? '' : ' with no email'}; not following up`);
    process.exit(3);
  }
  let result;
  try {
    result = await followUp(fastmail(), p, text);
  } catch (error) { fail(error.message); }
  if (result.stop) {
    console.log(`${p.name} ${result.stop} (${result.emailIds.join(', ')}); not following up`);
    process.exit(3);
  }
  console.log(JSON.stringify(result.preview ?? result.delivery, null, 2));
} else if (command === 'email-draft-update') {
  const [id, draftId, subject, file] = rest;
  if (!id || !draftId || !subject || !file) fail('usage: email-draft-update <person id> <old draft id> <subject> <body file> [--dry-run]');
  const p = one(id);
  if (!p.email) fail(`${p.name} has no email`);
  if (!p.message?.trim()) fail(`${p.name} has no expected draft message`);
  const text = readFileSync(file, 'utf8').trim();
  if (!text) fail(`${p.name} has an empty message`);
  if (dryRun) {
    console.log(`replace draft: ${draftId}\nto: ${p.email}\nsubject: ${subject}\n\n${text}`);
    process.exit(0);
  }
  let replacement;
  try {
    replacement = await fastmail().replaceDraft({ id: draftId, to: p.email, subject, text, expectedText: p.message });
  } catch (error) {
    fail(error.message);
  }
  if (!replacement.replaced) {
    console.log(JSON.stringify(replacement, null, 2));
    fail(replacement.warning);
  }
  const now = Date.now();
  const notes = [p.notes, `${new Date(now).toISOString().slice(0, 10)}: replaced fastmail draft ${draftId} with draft ${replacement.id} for ${p.email}`].filter(Boolean).join('\n');
  try {
    d1.write(`UPDATE outreach SET message = ${sql(text)}, status = ${sql(statusAfterDraft(p.status))}, notes = ${sql(notes)}, updated_at = ${now} WHERE id = ${sql(p.id)}`);
  } catch (error) {
    console.log(JSON.stringify(replacement, null, 2));
    fail(`Draft replacement succeeded (${replacement.id}), but tracker update failed; inspect the replacement before retrying: ${error.message}`);
  }
  console.log(JSON.stringify(replacement, null, 2));
} else if (['email', 'email-draft', 'email-send-draft'].includes(command)) {
  const [id, subject, file] = command === 'email-send-draft' ? [rest[0], rest[2], null] : rest;
  const draftId = command === 'email-send-draft' ? rest[1] : null;
  if (command === 'email-send-draft' && !draftId) fail('usage: email-send-draft <person id> <draft id> <subject> [--dry-run]');
  if (!subject) fail(command === 'email-send-draft'
    ? 'usage: email-send-draft <person id> <draft id> <subject> [--dry-run]'
    : `usage: ${command} <id> <subject> [body file] [--dry-run]`);
  const p = one(id);
  if (!p.email) fail(`${p.name} has no email`);
  if (command !== 'email-draft' && p.sent_via === 'email') fail(`${p.name} was already emailed`);
  const text = (file ? readFileSync(file, 'utf8') : p.message ?? fail(`${p.name} has no message`)).trim();
  if (!text) fail(`${p.name} has an empty message`);
  if (dryRun) {
    console.log(`to: ${p.email}\nsubject: ${subject}\n\n${text}`);
    process.exit(0);
  }
  let delivery;
  try {
    if (command === 'email-draft') delivery = await fastmail().createDraft({ to: p.email, subject, text });
    else if (command === 'email-send-draft') delivery = await fastmail().sendDraft({ id: draftId, to: p.email, subject, text });
    else if (process.env.FASTMAIL_JMAP_TOKEN) delivery = await fastmail().send({ to: p.email, subject, text });
    else {
      const send = ['gmail', '+send', '--to', p.email, '--from', 'Nick Khami <me@skeptrune.com>', '--subject', subject, '--body', messageHtml(text), '--html'];
      const env = { ...process.env, GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND: 'file', GOOGLE_WORKSPACE_CLI_CONFIG_DIR: `${process.env.HOME}/.config/gws-gmail` };
      const out = execFileSync('gws', send, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'inherit'] });
      const id = JSON.parse(out.slice(out.indexOf('{'))).id;
      if (!id) fail('gws returned no message id');
      delivery = { provider: 'gmail', id };
    }
  } catch (error) {
    fail(error.message);
  }
  if (command === 'email-draft') {
    const now = Date.now();
    const notes = [p.notes, `${new Date(now).toISOString().slice(0, 10)}: email draft for ${p.email}, ${delivery.provider} draft id ${delivery.id}`].filter(Boolean).join('\n');
    d1.write(`UPDATE outreach SET status = ${sql(statusAfterDraft(p.status))}, notes = ${sql(notes)}, updated_at = ${now} WHERE id = ${sql(p.id)}`);
    console.log(`drafted email for ${p.name} <${p.email}>: ${delivery.id}`);
    process.exit(0);
  }
  recordEmailed(p, delivery);
  console.log(`emailed ${p.name} <${p.email}>: ${delivery.id}`);
  if (delivery.warning) console.warn(delivery.warning);
} else if (command === 'wave') {
  const [file, ...flags] = rest;
  const capAt = flags.indexOf('--cap');
  const cap = capAt === -1 ? 30 : Number(flags[capAt + 1]);
  if (!file || !Number.isInteger(cap) || cap < 1) fail('usage: wave <plan.json> [--cap N] [--dry-run]');
  if (!process.env.FASTMAIL_JMAP_TOKEN) fail('wave sends only through Fastmail, and FASTMAIL_JMAP_TOKEN is not set');
  const people = JSON.parse(readFileSync(file, 'utf8')).map((row) => {
    const p = one(row.id);
    const followup = row.followup === true;
    const subject = followup ? null : row.subject?.trim();
    const text = row.body?.trim();
    if (!p.email || !text || (!followup && !subject)) fail(`${p.name} needs an email, ${followup ? '' : 'a subject and '}a body`);
    if (followup && !p.sent_at) fail(`${p.name} was never emailed, so there is no thread to follow up in`);
    if (!followup && !row.again && (p.sent_via === 'email' || !['new', 'drafted'].includes(p.status))) fail(`${p.name} is ${p.status}${p.sent_via === 'email' ? ' and was already emailed' : ''}; add "again": true to send a new pitch`);
    if (!followup && ['declined', 'no_contact'].includes(p.status)) fail(`${p.name} is ${p.status}; not emailing`);
    return { p, subject, text, followup };
  });
  const addresses = people.map(({ p }) => p.email.toLowerCase());
  const repeated = addresses.find((a, i) => addresses.indexOf(a) !== i);
  if (repeated) fail(`${repeated} is in the wave twice`);
  const log = (line) => console.log(`${new Date().toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles' })} ${line}`);
  const client = fastmail();
  if (dryRun) {
    for (const { p, subject, text, followup } of people) {
      const check = followup && p.status === 'sent' ? await followUp(client, p, text) : null;
      const skip = followup && (p.status !== 'sent' ? `is ${p.status}` : check.stop && `${check.stop} (${check.emailIds.join(', ')})`);
      console.log(skip ? `SKIP ${p.name}: ${skip}\n----` : `${followup ? 'reply ' : ''}to: ${p.email}\n${followup ? `in thread: ${check.preview?.subject ?? '?'}` : `subject: ${subject}`}\n\n${text}\n\n----`);
    }
    log(`${people.length} checked`);
    process.exit(0);
  }
  const start = Date.now();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const halt = (reason, bounced = []) => {
    for (const { p } of people.filter(({ p }) => bounced.includes(p.email.toLowerCase()))) {
      const notes = [one(p.id).notes, `${new Date().toISOString().slice(0, 10)}: bounced`].join('\n');
      d1.write(`UPDATE outreach SET status = 'no_contact', notes = ${sql(notes)}, updated_at = ${Date.now()} WHERE id = ${sql(p.id)}`);
    }
    log(`STOP ${reason}`);
    process.exit(1);
  };
  log(`START ${people.length} emails, cap ${cap} today`);
  let replies = 0; // follow-ups this wave sent; the tracker only dates first emails
  for (const [i, { p, subject, text, followup }] of people.entries()) {
    const bounced = await bouncedSince(client, addresses, start);
    if (bounced.length) halt(`bounce for ${bounced.join(', ')}; ${people.length - i} left unsent`, bounced);
    const [{ n }] = d1.read(`SELECT COUNT(*) AS n FROM outreach WHERE sent_via = 'email' AND sent_at >= ${pacificMidnight()}`);
    if (n + replies >= cap) halt(`${n} first emails and ${replies} follow-ups went out today (cap ${cap}); ${people.length - i} left unsent`);
    let result;
    try {
      if (!followup) {
        result = { delivery: await client.send({ to: p.email, subject, text }) };
        recordEmailed(p, result.delivery, `; subject: ${subject}`);
      } else {
        const current = one(p.id); // a reply or bounce may have been logged since the wave started
        result = current.status === 'sent' ? await followUp(client, current, text) : { stop: current.status, emailIds: [] };
      }
    } catch (error) {
      halt(`${followup ? 'follow-up' : 'send'} to ${p.email} failed: ${error.message}; ${people.length - i} left unsent`);
    }
    if (result.stop) {
      log(`SKIP ${i + 1}/${people.length} ${p.name}: ${result.stop}`);
      continue;
    }
    if (followup) replies++;
    log(`${followup ? 'FOLLOWED UP' : 'SENT'} ${i + 1}/${people.length} ${p.name} <${p.email}> ${result.delivery.id}`);
    if (i < people.length - 1) await sleep((180 + Math.floor(Math.random() * 121)) * 1000);
  }
  await sleep(240_000); // a bounce for the last address usually lands within a few minutes
  const late = await bouncedSince(client, addresses, start);
  if (late.length) halt(`bounce for ${late.join(', ')} after the last send`, late);
  log('DONE');
} else {
  fail('usage: npm run outreach -- import|list|show|draft|sent|status|set|mail-status|mail-search|mail-read|mail-mark-read|mail-attachment|mail-send|mail-reply|mail-send-reply-draft|email-draft|email-draft-update|email-send-draft|email-send-reply-draft|email-reply|followup|email|wave ... (see scripts/outreach.mjs)');
}
