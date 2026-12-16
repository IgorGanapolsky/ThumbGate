#!/usr/bin/env node
'use strict';

/**
 * Outreach gate. Every sending path runs `check` before any outbound message to
 * a person or company and `record` after. The gate decides from evidence it
 * collects itself, never from flags an agent asserts:
 *
 *  - do-not-contact floor: config/outreach-seed.json (in the repo, always on)
 *    plus the working ledger. Domains match their subdomains.
 *  - Gmail history: the gate looks up every thread that mentions the recipient
 *    or its domain (`in:anywhere`, so Trash, Spam, Sent and every alias) through
 *    the Gmail API and computes a hash of what it found. An agent cannot skip a
 *    trashed thread or invent a thread id.
 *  - Prior contact blocks (exit 4) until the caller re-runs with
 *    `--ack-history <hash>` where the hash is the one the gate printed. Any new
 *    message changes the hash, so an old acknowledgement stops working.
 *  - Anything unsure fails closed (exit 3): no Gmail credentials, API error,
 *    unparseable recipient, ledger thread Gmail does not return.
 *
 * Exit codes: 0 allow, 2 do-not-contact, 3 unsure (fail closed), 4 prior contact.
 *
 * Gmail access (env): OUTREACH_GMAIL_TOKEN (an access token), or
 * OUTREACH_GMAIL_CLIENT_ID + OUTREACH_GMAIL_CLIENT_SECRET + OUTREACH_GMAIL_REFRESH_TOKEN.
 * Tests point OUTREACH_GMAIL_BASE / OUTREACH_OAUTH_URL at a local server.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const SEED = path.join(__dirname, '..', 'config', 'outreach-seed.json');
const SHARED_LEDGER = '/mnt/project-files/outreach/ledger.json';
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com', 'proton.me', 'protonmail.com']);

/** Working ledger: env override, else the shared folder where it is writable, else the home dir. */
function ledgerPath({ env = process.env, shared = SHARED_LEDGER, home = os.homedir() } = {}) {
  if (env.OUTREACH_LEDGER) return env.OUTREACH_LEDGER;
  try {
    if (fs.existsSync(shared)) return shared;
    const dir = path.dirname(shared);
    if (fs.existsSync(dir)) { fs.accessSync(dir, fs.constants.W_OK); return shared; }
  } catch { /* not usable on this box */ }
  return path.join(home, '.thumbgate', 'outreach-ledger.json');
}

function normalizeAddress(raw) {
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

/** The mailbox as written (lowercased, display name stripped) before any +tag or Gmail-dot canonicalization. */
function rawMailbox(raw) {
  const text = String(raw || '').replace(/"(?:\\.|[^"\\])*"/g, ' ');
  const b = text.match(/<([^>]*)>/);
  return (b ? b[1] : text).trim().toLowerCase();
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

function readJson(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || !Array.isArray(data.contacts)) throw new Error(`${file} has no contacts array`);
  return data;
}

/** Working ledger; a missing file is an empty ledger (Gmail is the source of truth), a corrupt one fails closed. */
function loadLedger(file = ledgerPath()) {
  if (!fs.existsSync(file)) return { contacts: [] };
  return readJson(file);
}

function loadSeed(file = SEED) { return readJson(file); }

/** Addresses and domains of every seeded do-not-contact entry, for other senders (the inbox sentinel). */
function seedDoNotContact(file = SEED) {
  return loadSeed(file).contacts.filter((c) => c.doNotContact).flatMap((c) => [...(c.addresses || []), ...(c.domains || [])]);
}

function saveLedger(data, file = ledgerPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

function domainMatches(listed, domain) {
  const d = String(listed || '').toLowerCase();
  if (!d || FREE_MAIL.has(d)) return false;
  return domain === d || domain.endsWith(`.${d}`);
}

function matches(contact, addr) {
  const domain = addr.split('@')[1];
  const addrs = (contact.addresses || []).map(normalizeAddress).filter(Boolean);
  if (addrs.includes(addr)) return true;
  return (contact.domains || []).some((d) => domainMatches(d, domain));
}

function findContacts(contacts, recipients) {
  const out = [];
  for (const r of recipients) {
    const addr = normalizeAddress(r);
    if (!addr) return { error: `unparseable recipient: ${r}` };
    for (const c of contacts) if (matches(c, addr) && !out.includes(c)) out.push(c);
  }
  return { contacts: out };
}

// ---- Gmail history (the gate reads it, the caller cannot assert it) ----

function gmailBase() { return (process.env.OUTREACH_GMAIL_BASE || 'https://gmail.googleapis.com').replace(/\/$/, ''); }

async function accessToken() {
  if (process.env.OUTREACH_GMAIL_TOKEN) return process.env.OUTREACH_GMAIL_TOKEN;
  const id = process.env.OUTREACH_GMAIL_CLIENT_ID;
  const secret = process.env.OUTREACH_GMAIL_CLIENT_SECRET;
  const refresh = process.env.OUTREACH_GMAIL_REFRESH_TOKEN;
  if (!id || !secret || !refresh) {
    throw new Error('no Gmail credentials: set OUTREACH_GMAIL_TOKEN, or OUTREACH_GMAIL_CLIENT_ID + OUTREACH_GMAIL_CLIENT_SECRET + OUTREACH_GMAIL_REFRESH_TOKEN');
  }
  const res = await fetch(process.env.OUTREACH_OAUTH_URL || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: 'refresh_token' }),
  });
  if (!res.ok) throw new Error(`Gmail token refresh failed: HTTP ${res.status}`);
  const body = await res.json();
  if (!body.access_token) throw new Error('Gmail token refresh returned no access_token');
  return body.access_token;
}

async function gmailGet(pathAndQuery, token) {
  const res = await fetch(`${gmailBase()}${pathAndQuery}`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Gmail API ${pathAndQuery.split('?')[0]} failed: HTTP ${res.status}`);
  return res.json();
}

function header(msg, name) {
  const h = ((msg.payload || {}).headers || []).find((x) => String(x.name).toLowerCase() === name);
  return h ? String(h.value) : '';
}

/**
 * Gmail search: anything that mentions the recipient (as normalized and as written),
 * plus, for a company domain, what Igor ever sent anyone there. Inbound mail from a
 * big domain (github.com notifications) is not contact history, so it is not pulled in.
 */
// A mailbox that is safe inside a Gmail query: no whitespace, parentheses, braces, quotes, colons or other operators.
// The raw form (with its +tag) is searched only when it passes; otherwise a crafted tag such as "a+x)zz(y@corp.example"
// could AND the search with a no-match term, return zero threads and turn prior contact into ALLOW (review of #6425).
const QUERY_SAFE = /^[a-z0-9._%+!#$&'*\/=?^|~-]+@[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
function querySafe(addr) { return typeof addr === 'string' && QUERY_SAFE.test(addr); }

function historyQuery(addr, raw) {
  if (!querySafe(addr)) throw new Error('recipient ' + JSON.stringify(String(addr)) + ' is not a plain mailbox; refusing to build a Gmail query from it');
  const domain = addr.split('@')[1];
  const forms = [...new Set([addr, raw].filter(querySafe))];
  const who = forms.flatMap((a) => [`to:${a}`, `from:${a}`, `cc:${a}`, `bcc:${a}`]);
  let q = `in:anywhere (${who.join(' OR ')})`;
  if (!FREE_MAIL.has(domain)) q += ` OR in:anywhere (in:sent OR from:me OR in:drafts) (to:${domain} OR cc:${domain} OR bcc:${domain})`;
  return q;
}

const MAX_THREADS = 100;
const BODY_CHARS = 1200;

/** Plain text of a Gmail message payload (multipart walked, HTML tags stripped when no text/plain part). */
function messageText(payload) {
  const parts = [];
  (function walk(p) {
    if (!p) return;
    if (p.body && p.body.data && /^text\//.test(p.mimeType || '')) parts.push({ type: p.mimeType, data: p.body.data });
    for (const c of p.parts || []) walk(c);
  })(payload);
  const pick = parts.find((x) => x.type === 'text/plain') || parts.find((x) => x.type === 'text/html');
  if (!pick) return '';
  const raw = Buffer.from(String(pick.data).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  return (pick.type === 'text/html' ? raw.replace(/<[^>]*>/g, ' ') : raw).replace(/\s+/g, ' ').trim().slice(0, BODY_CHARS);
}

/** Every Gmail thread (Trash and Spam included) that mentions one recipient, read in full. */
async function fetchHistory(addr, token, raw) {
  const q = encodeURIComponent(historyQuery(addr, raw));
  const ids = [];
  let page = '';
  let truncated = false;
  do {
    const list = await gmailGet(`/gmail/v1/users/me/threads?q=${q}&includeSpamTrash=true&maxResults=100${page}`, token);
    for (const t of list.threads || []) if (!ids.includes(t.id)) ids.push(t.id);
    page = list.nextPageToken ? `&pageToken=${encodeURIComponent(list.nextPageToken)}` : '';
    // More than MAX_THREADS: keep the newest MAX_THREADS (Gmail lists newest first) instead of throwing with no way
    // out. It is prior contact either way, so the gate still blocks until the printed hash is acknowledged, and a new
    // thread shifts the newest set and changes the hash (review of #6425).
    if (ids.length > MAX_THREADS) { truncated = true; break; }
  } while (page);
  const threads = [];
  if (truncated) threads.truncated = true;
  for (const id of ids.slice(0, MAX_THREADS).sort()) {
    const t = await gmailGet(`/gmail/v1/users/me/threads/${encodeURIComponent(id)}?format=full`, token);
    threads.push({
      id,
      messages: (t.messages || []).map((m) => ({
        id: m.id,
        date: m.internalDate || '',
        labels: [...(m.labelIds || [])].sort(),
        from: header(m, 'from'),
        to: header(m, 'to'),
        cc: header(m, 'cc'),
        subject: header(m, 'subject'),
        snippet: m.snippet || '',
        body: messageText(m.payload) || m.snippet || '',
      })),
    });
  }
  return threads;
}

/** Hash only fields that change when a message is added, never read state or labels. */
function hashThreads(threads) {
  const stable = threads.map((t) => ({ id: t.id, messages: t.messages.map((m) => ({ id: m.id, date: m.date, from: m.from, to: m.to, cc: m.cc, subject: m.subject })) }));
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

function summarize(threads) {
  return threads.flatMap((t) => t.messages.map((m) => {
    const when = m.date ? new Date(Number(m.date)).toISOString().slice(0, 10) : '?';
    const trash = m.labels.includes('TRASH') ? ' [TRASH]' : '';
    return `  thread ${t.id} ${when} from ${m.from} to ${m.to}${trash}: "${m.subject}" ${m.body || m.snippet}`.slice(0, 1500);
  }));
}

/**
 * Decide. opts: {ackHistory: hash string, fetchHistory(addr) -> threads[]} .
 * `history` is only called after the do-not-contact checks pass.
 */
async function check(seed, ledger, recipients, opts = {}) {
  if (!recipients.length) return { code: 3, reason: 'FAIL CLOSED: no recipients given (--to is empty).' };
  const all = [...seed.contacts, ...ledger.contacts];
  const found = findContacts(all, recipients);
  if (found.error) return { code: 3, reason: `FAIL CLOSED: ${found.error}` };
  const dnc = found.contacts.find((c) => c.doNotContact);
  if (dnc) return { code: 2, reason: `BLOCKED do-not-contact: ${dnc.name} (${dnc.dncReason || 'no reason recorded'})` };

  let threads;
  const truncatedFor = [];
  try {
    const perRecipient = [];
    for (const r of recipients) {
      const got = await opts.fetchHistory(normalizeAddress(r), rawMailbox(r));
      if (got && got.truncated) truncatedFor.push(normalizeAddress(r));
      perRecipient.push(...got);
    }
    const byId = new Map(perRecipient.map((t) => [t.id, t]));
    threads = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  } catch (e) {
    return { code: 3, reason: `FAIL CLOSED: could not read Gmail history (${e.message}). Nothing may be sent without it.` };
  }

  const ledgerPrior = found.contacts.filter((c) => (c.messages || []).length > 0);
  const known = [...new Set(ledgerPrior.flatMap((c) => (c.messages || []).map((m) => m.thread).filter(Boolean)))];
  const seen = new Set(threads.map((t) => t.id));
  const gone = known.filter((id) => !seen.has(id));
  if (gone.length) {
    return { code: 3, reason: `FAIL CLOSED: the ledger records Gmail thread(s) ${gone.join(', ')} that Gmail did not return (deleted, or searched the wrong account). Resolve before sending.` };
  }

  if (!threads.length && !ledgerPrior.length) return { code: 0, reason: 'ALLOW (no prior contact in Gmail incl. Trash, none in the ledger)' };

  const hash = hashThreads(threads);
  const notes = ledgerPrior.flatMap((c) => (c.commitments || []).map((x) => `  COMMITMENT (${c.name}): ${x}`));
  if (String(opts.ackHistory || '').toLowerCase() === hash) return { code: 0, reason: `ALLOW (history acknowledged, ${threads.length} thread(s), hash ${hash})` };
  const stale = opts.ackHistory ? '\nYour --ack-history does not match: the history changed or the value is not the one this gate printed.' : '';
  const capped = truncatedFor.length ? '\nMore than ' + MAX_THREADS + ' Gmail threads mention ' + truncatedFor.join(', ') + ': showing the newest ' + MAX_THREADS + ' per recipient; the hash covers exactly those.' : '';
  return {
    code: 4,
    reason: `PRIOR CONTACT, ${threads.length} Gmail thread(s). Read them, make the new message consistent (never a second version of something already sent, never a new promise that contradicts an old one), then re-run with --ack-history ${hash}${stale}${capped}\n${[...summarize(threads), ...notes].join('\n')}`,
  };
}

function record(ledger, entry) {
  const addr = normalizeAddress(entry.to);
  if (!addr) throw new Error('record needs a valid --to');
  let c = ledger.contacts.find((x) => matches(x, addr));
  if (!c) {
    const domain = addr.split('@')[1];
    c = { name: entry.name || addr, addresses: [addr], domains: FREE_MAIL.has(domain) ? [] : [domain], status: 'contacted', doNotContact: false, messages: [], commitments: [] };
    ledger.contacts.push(c);
  }
  // A contact written by hand or by an older version may lack these arrays (trail 2586).
  if (!Array.isArray(c.messages)) c.messages = [];
  if (!Array.isArray(c.commitments)) c.commitments = [];
  c.messages.push({ date: entry.date || new Date().toISOString(), direction: 'sent', subject: entry.subject || '', thread: entry.thread || '', sender: entry.sender || '', summary: entry.summary || '' });
  if (entry.commitment) c.commitments.push(entry.commitment);
  return c;
}

/** Serialize the whole load/modify/save transaction across agents (mkdir lock). */
function withLock(fn, file = ledgerPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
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

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // A flag with no value (last, or followed by another flag) is true, never the next flag's name.
    if (a.startsWith('--')) o[a.slice(2)] = (i + 1 < argv.length && !argv[i + 1].startsWith('--')) ? argv[++i] : true;
    else o._.push(a);
  }
  return o;
}

const USAGE = 'usage: outreach-ledger.js check --to a@b.com[,c@d.com] [--ack-history HASH] | record --to a@b.com[,c@d.com] --subject S --thread ID --sender ADDR --summary TEXT [--commitment TEXT]';

async function run(o) {
  const cmd = o._[0];
  const valueless = ['to', 'ack-history', 'subject', 'thread', 'sender', 'summary', 'commitment', 'name'].filter((k) => o[k] === true);
  if (valueless.length) {
    console.error('FAIL CLOSED: --' + valueless.join(', --') + ' needs a value.\n' + USAGE);
    return 3;
  }
  const recipients = splitRecipients(o.to);
  let seed;
  try { seed = loadSeed(); } catch (e) {
    console.error(`FAIL CLOSED: cannot read ${SEED}: ${e.message}`);
    return 3;
  }
  if (cmd === 'check') {
    let ledger;
    try { ledger = loadLedger(); } catch (e) {
      console.error(`FAIL CLOSED: cannot read ledger ${ledgerPath()}: ${e.message}`);
      return 3;
    }
    const r = await check(seed, ledger, recipients, {
      ackHistory: o['ack-history'],
      fetchHistory: async (addr, raw) => fetchHistory(addr, await accessToken(), raw),
    });
    console.log(r.reason);
    return r.code;
  }
  if (cmd === 'record') {
    if (!recipients.length || recipients.some((r) => !normalizeAddress(r))) throw new Error('record needs valid --to address(es)');
    // The thread id is what lets a later check prove the message exists in Gmail; a record without it is unverifiable.
    if (!o.thread || !o.subject) throw new Error('record needs --thread (the Gmail thread id of the sent message) and --subject');
    return withLock(() => {
      const ledger = loadLedger();
      for (const to of recipients) record(ledger, { to, name: recipients.length === 1 ? o.name : undefined, subject: o.subject, thread: o.thread, sender: o.sender, summary: o.summary, commitment: o.commitment });
      saveLedger(ledger);
      console.log(`recorded ${recipients.length} in ${ledgerPath()}`);
      return 0;
    });
  }
  console.error(USAGE);
  return 3;
}

async function main(argv) {
  try { return await run(parseArgs(argv)); } catch (e) {
    console.error(`FAIL CLOSED: ${e.message}`);
    return 3;
  }
}

if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c));
module.exports = { seedDoNotContact, rawMailbox, querySafe, parseArgs, MAX_THREADS, splitRecipients, normalizeAddress, check, record, findContacts, loadLedger, loadSeed, saveLedger, fetchHistory, historyQuery, hashThreads, ledgerPath, main };
