#!/usr/bin/env node
'use strict';

/**
 * Outreach ledger: one record per external contact (every message sent, status,
 * commitments, do-not-contact). Every sending path runs `check` before it sends
 * and `record` after. Fails closed: a missing/unreadable ledger, a missing
 * attestation that the full Gmail history (incl. Trash, Sent, all aliases) was
 * read, or any prior contact without a history acknowledgement blocks the send.
 *
 * Exit codes: 0 allow, 2 blocked (do-not-contact), 3 blocked (unsure / fail
 * closed), 4 blocked (prior contact: read history, then re-run with
 * --ack-history).
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_LEDGER = '/mnt/project-files/outreach/ledger.json';
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com', 'proton.me', 'protonmail.com']);

function ledgerPath() { return process.env.OUTREACH_LEDGER || DEFAULT_LEDGER; }

// Non-email contacts: "channel:handle" (reddit:someuser, x:handle) and phone numbers.
function normalizeHandle(raw) {
  const t = String(raw || '').trim().toLowerCase();
  const h = t.match(/^([a-z][a-z0-9_-]{1,20}):@?([a-z0-9._-]{1,64})$/);
  if (h && !t.includes('@', h[1].length + 2)) return `${h[1]}:${h[2]}`;
  if (/^\+?[\d\s().-]{7,20}$/.test(t) && t.replace(/\D/g, '').length >= 7) return `tel:${t.replace(/\D/g, '')}`;
  return null;
}

function normalizeAddress(raw) {
  const handle = normalizeHandle(raw);
  if (handle) return handle;
  // Drop quoted display names (with escapes) so text inside them can never be read as the mailbox.
  const text = String(raw || '').replace(/"(?:\\.|[^"\\])*"/g, ' ');
  const brackets = text.match(/<[^>]*>/g) || [];
  if (brackets.length > 1) return null; // ambiguous: fail closed
  const addr = (brackets.length ? brackets[0].slice(1, -1) : text).trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  if (at < 1) return null;
  const local = addr.slice(0, at).split('+')[0];
  const domain = addr.slice(at + 1);
  // Strict mailbox only: comments, spaces or stray punctuation fail closed instead of matching a different contact.
  if (!/^[^\s@<>()[\]",;:\\]+$/.test(local) || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(domain)) return null;
  // Gmail ignores dots and treats googlemail.com as gmail.com; apply only to those domains.
  if (domain === 'gmail.com' || domain === 'googlemail.com') return `${local.replace(/\./g, '')}@gmail.com`;
  return `${local}@${domain}`;
}

function loadLedger(file = ledgerPath()) {
  if (!fs.existsSync(file)) saveLedger({ contacts: [] }, file); // first use: seed an empty ledger
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || !Array.isArray(data.contacts)) throw new Error('ledger has no contacts array');
  for (const c of data.contacts) {
    for (const k of ['addresses', 'domains', 'messages', 'commitments']) {
      if (c[k] === undefined) c[k] = [];
      else if (!Array.isArray(c[k])) throw new Error(`ledger contact ${c.name || '?'} has a non-array ${k}`);
    }
  }
  return data;
}

function saveLedger(data, file = ledgerPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

function matches(contact, addr) {
  const domain = addr.includes('@') ? addr.split('@')[1] : null;
  const addrs = (contact.addresses || []).map(normalizeAddress).filter(Boolean);
  if (addrs.includes(addr)) return true;
  return !!domain && (contact.domains || []).some((d) => d.toLowerCase() === domain && !FREE_MAIL.has(domain));
}

function findContacts(ledger, recipients) {
  const out = [];
  for (const r of recipients) {
    const addr = normalizeAddress(r);
    if (!addr) return { error: `unparseable recipient: ${r}` };
    for (const c of ledger.contacts) if (matches(c, addr) && !out.includes(c)) out.push(c);
  }
  return { contacts: out };
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Pure decision function. opts: {threads: string[], readHash: string, ackHistory}
 * Evidence the caller supplies (the script cannot verify it against Gmail; it makes skipping
 * the read an explicit, logged act rather than an implicit one): the caller must name every Gmail thread id
 * it read (Trash included; the literal 'none' if the search found nothing) and
 * the sha256 of the text it read. Every thread id the ledger already knows for a
 * matched contact must be among them, so a skipped or trashed thread fails closed.
 */
function check(ledger, recipients, opts = {}) {
  if (!recipients.length) return { code: 3, reason: 'FAIL CLOSED: no recipients given (--to is empty).' };
  const threads = (opts.threads || []).map((t) => String(t).trim()).filter(Boolean);
  if (!threads.length || !HEX64.test(String(opts.readHash || '').toLowerCase())) {
    return { code: 3, reason: 'FAIL CLOSED: evidence missing. Pass --threads <gmail thread ids read, in:anywhere incl. Trash, or none> and --read-hash <sha256 of the text read>.' };
  }
  const found = findContacts(ledger, recipients);
  if (found.error) return { code: 3, reason: `FAIL CLOSED: ${found.error}` };
  const dnc = found.contacts.find((c) => c.doNotContact);
  if (dnc) return { code: 2, reason: `BLOCKED do-not-contact: ${dnc.name} (${dnc.dncReason || 'no reason recorded'})` };
  const prior = found.contacts.filter((c) => (c.messages || []).length > 0);
  const known = new Set(prior.flatMap((c) => (c.messages || []).map((m) => m.thread).filter(Boolean)));
  const missing = [...known].filter((id) => !threads.includes(id));
  if (missing.length) {
    return { code: 3, reason: `FAIL CLOSED: ledger knows Gmail thread(s) you did not read: ${missing.join(', ')}. Read them (Trash included) and pass their ids in --threads.` };
  }
  if (prior.length && threads.length === 1 && threads[0] === 'none') {
    return { code: 3, reason: 'FAIL CLOSED: --threads none contradicts prior contact in the ledger. Search Gmail in:anywhere again.' };
  }
  const gmailThreads = threads.filter((t) => t !== 'none');
  if (!prior.length && gmailThreads.length && !opts.ackHistory) {
    return { code: 4, reason: `PRIOR CONTACT in Gmail but not in the ledger (thread(s) ${gmailThreads.join(', ')}). Read them, make the new message consistent, then re-run with --ack-history.` };
  }
  if (prior.length && !opts.ackHistory) {
    const lines = prior.flatMap((c) => [
      `${c.name}: status=${c.status}`,
      ...(c.messages || []).map((m) => `  ${m.date} ${m.direction} "${m.subject}" ${m.summary || ''}`),
      ...(c.commitments || []).map((x) => `  COMMITMENT: ${x}`),
    ]);
    return { code: 4, reason: `PRIOR CONTACT. Read this, make the new message consistent with it, then re-run with --ack-history:\n${lines.join('\n')}` };
  }
  return { code: 0, reason: 'ALLOW' };
}

function record(ledger, entry) {
  const addr = normalizeAddress(entry.to);
  if (!addr) throw new Error('record needs a valid --to');
  if (!String(entry.thread || '').trim()) throw new Error('record needs --thread (the Gmail thread id, or a message URL/id for non-email channels)');
  let c = ledger.contacts.find((x) => (x.addresses || []).map(normalizeAddress).includes(addr)) || ledger.contacts.find((x) => matches(x, addr));
  if (!c) {
    const d = addr.includes('@') ? addr.split('@')[1] : null;
    c = { name: entry.name || addr, addresses: [addr], domains: d && !FREE_MAIL.has(d) ? [d] : [], status: 'contacted', doNotContact: false, messages: [], commitments: [] };
    ledger.contacts.push(c);
  }
  c.messages.push({ date: entry.date || new Date().toISOString(), direction: 'sent', subject: entry.subject || '', thread: entry.thread || '', sender: entry.sender || '', summary: entry.summary || '' });
  if (entry.commitment) c.commitments.push(entry.commitment);
  return c;
}

/** Serialize the whole load/modify/save transaction across agents (mkdir lock). */
function withLock(fn, file = ledgerPath()) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 10000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.rmdirSync(lock); } catch { /* raced */ }
      if (Date.now() > deadline) throw new Error('ledger busy: could not take lock');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch { /* already gone */ } }
}

// Split on commas that sit outside quoted names and angle brackets.
function splitRecipients(value) {
  const out = [];
  let cur = '';
  let quoted = false;
  let angle = false;
  let escaped = false;
  for (const ch of String(value || '')) {
    if (escaped) { escaped = false; cur += ch; continue; }
    if (quoted && ch === '\\') { escaped = true; cur += ch; continue; }
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '<') angle = true;
    else if (!quoted && ch === '>') angle = false;
    if (ch === ',' && !quoted && !angle) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (k === 'ack-history') o[k] = true;
      else o[k] = argv[++i];
    } else o._.push(a);
  }
  return o;
}

function main(argv) {
  const o = parseArgs(argv);
  const cmd = o._[0];
  try {
    return withLock(() => run(o, cmd));
  } catch (e) {
    console.error(`FAIL CLOSED: ${e.message}`);
    return 3;
  }
}

function run(o, cmd) {
  let ledger;
  try { ledger = loadLedger(); } catch (e) {
    console.error(`FAIL CLOSED: cannot read ledger ${ledgerPath()}: ${e.message}`);
    return 3;
  }
  const recipients = splitRecipients(o.to);
  if (cmd === 'check') {
    const r = check(ledger, recipients, { threads: String(o.threads || '').split(','), readHash: o['read-hash'], ackHistory: o['ack-history'] });
    ledger.checks = (ledger.checks || []).slice(-199).concat({ at: new Date().toISOString(), to: recipients, threads: o.threads || '', readHash: o['read-hash'] || '', code: r.code });
    saveLedger(ledger);
    console.log(r.reason);
    return r.code;
  }
  if (cmd === 'record') {
    if (!recipients.length || recipients.some((r) => !normalizeAddress(r))) throw new Error('record needs valid --to address(es) or channel:handle');
    for (const to of recipients) record(ledger, { to, name: recipients.length === 1 ? o.name : undefined, subject: o.subject, thread: o.thread, sender: o.sender, summary: o.summary, commitment: o.commitment });
    saveLedger(ledger);
    console.log(`recorded ${recipients.length}`);
    return 0;
  }
  console.error('usage: outreach-ledger.js check --to a@b.com[,c@d.com] --threads id1,id2|none --read-hash SHA256 [--ack-history] | record --to a@b.com[,c@d.com] --subject S --thread ID --sender ADDR --summary TEXT [--commitment TEXT]');
  return 3;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = {
  splitRecipients, normalizeAddress, check, record, findContacts, loadLedger, saveLedger };
