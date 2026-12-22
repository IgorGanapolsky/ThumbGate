#!/usr/bin/env node
'use strict';

/**
 * Outreach gate. Every sending path runs `check` before any outbound message to
 * a person or company and `record` after. The gate decides from evidence it
 * collects itself, never from flags an agent asserts:
 *
 *  - do-not-contact floor: private seed (~/.thumbgate/outreach-seed.json or
 *    THUMBGATE_OUTREACH_SEED; legacy config/outreach-seed.json), always on
 *    plus the working ledger. Domains match their subdomains.
 *  - Gmail history: the gate looks up every thread that mentions the recipient
 *    or its domain (`in:anywhere`, so Trash, Spam, Sent and every alias) through
 *    the Gmail API and computes a hash of what it found. An agent cannot skip a
 *    trashed thread or invent a thread id.
 *  - Prior contact blocks (exit 4) until the caller re-runs with
 *    `--ack-history <hash>` where the hash is the one the gate printed. Any new
 *    message changes the hash, so an old acknowledgement stops working.
 *  - Anything unsure fails closed (exit 3): no Gmail credentials, API error,
 *    unparseable recipient, ledger thread Gmail does not return, recipient
 *    reserved by another sender.
 *  - Recipients: email addresses, channel-qualified handles (reddit:user,
 *    github:user, x:user, bluesky:handle, linkedin:slug, ...) and phone numbers
 *    (+1 555 123 4567 or tel:+15551234567). Gmail cannot see DMs or texts, so
 *    handles and phones are judged from the ledger and need the channel history
 *    hash (--channel-history, "none" if empty).
 *  - Duplicates: check takes --message-hash (sha256 of the exact message to
 *    send) and exits 5 when that message was already sent to the contact.
 *  - An allowed check reserves the recipients until record, release, or expiry,
 *    so two senders cannot both pass the gate for the same person.
 *
 * Exit codes: 0 allow, 2 do-not-contact, 3 unsure (fail closed), 4 prior
 * contact, 5 duplicate.
 *
 * Gmail access (env): OUTREACH_GMAIL_TOKEN (an access token), or
 * OUTREACH_GMAIL_CLIENT_ID + OUTREACH_GMAIL_CLIENT_SECRET + OUTREACH_GMAIL_REFRESH_TOKEN.
 * Tests point OUTREACH_GMAIL_BASE / OUTREACH_OAUTH_URL at a local server.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// 2026-12-20: the do-not-contact floor moved out of the public repo (it names people and
// companies). Resolution order: THUMBGATE_OUTREACH_SEED env, the private local copy
// ~/.thumbgate/outreach-seed.json, then the legacy repo path (kept for old checkouts).
// If none can be read, the gate FAILS CLOSED (exit 3) rather than treating the floor as empty.
const LEGACY_SEED = path.join(__dirname, '..', 'config', 'outreach-seed.json');
const TEST_FIXTURE_SEED = path.join(__dirname, '..', 'tests', 'fixtures', 'outreach-seed.fixture.json');
function seedPath({ env = process.env, home = os.homedir() } = {}) {
  if (env.THUMBGATE_OUTREACH_SEED) return env.THUMBGATE_OUTREACH_SEED;
  // Unit tests (node --test sets NODE_TEST_CONTEXT) prefer the synthetic fixture before
  // any private local seed so suite results never depend on operator files. Production
  // never sets NODE_TEST_CONTEXT.
  if (env.NODE_TEST_CONTEXT && fs.existsSync(TEST_FIXTURE_SEED)) return TEST_FIXTURE_SEED;
  const local = path.join(home, '.thumbgate', 'outreach-seed.json');
  if (fs.existsSync(local)) return local;
  if (fs.existsSync(LEGACY_SEED)) return LEGACY_SEED;
  return local;
}
const SEED = seedPath();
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

const CHANNELS = Object.freeze({ reddit: 'reddit', github: 'github', x: 'x', twitter: 'x', bluesky: 'bluesky', bsky: 'bluesky', linkedin: 'linkedin', hn: 'hn', discord: 'discord', skool: 'skool', threads: 'threads', instagram: 'instagram', slack: 'slack', telegram: 'telegram' });
const HEX64 = /^[0-9a-f]{64}$/;
const DEFAULT_RESERVATION_TTL_MS = 30 * 60 * 1000;

function reservationTtlMs() {
  const n = Number(process.env.OUTREACH_RESERVATION_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RESERVATION_TTL_MS;
}

function normalizePhone(raw) {
  const text = String(raw || '').trim().replace(/^(tel|sms):/i, '');
  if (!/^\+?[\d\s().-]+$/.test(text)) return null;
  let digits = text.replace(/\D/g, '');
  if (!text.startsWith('+') && digits.length === 10) digits = `1${digits}`; // NANP default
  if (digits.length < 8 || digits.length > 15) return null;
  return `tel:+${digits}`;
}

/**
 * Canonical key for any recipient: an email address, `<channel>:<handle>` or
 * `tel:+<digits>`. A bare handle with no channel, or an unknown channel, is null (fail closed).
 */
function normalizeRecipient(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const m = text.match(/^([a-z]+):(.*)$/i);
  const schemeForm = Boolean(m) && (!text.includes('@') || /^[a-z]+:@/i.test(text));
  if (schemeForm) {
    const scheme = m[1].toLowerCase();
    if (scheme === 'tel' || scheme === 'sms' || scheme === 'whatsapp') return normalizePhone(m[2]);
    if (scheme === 'mailto') return normalizeAddress(m[2]);
    const channel = CHANNELS[scheme];
    if (!channel) return null;
    let handle = m[2].trim().toLowerCase().replace(/^@/, '');
    if (channel === 'reddit') handle = handle.replace(/^\/?u\//, '');
    if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(handle)) return null;
    return `${channel}:${handle}`;
  }
  if (text.includes('@')) return normalizeAddress(text);
  return normalizePhone(text);
}

function isEmailKey(key) { return key.includes('@'); }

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

/** Fill in missing arrays so a record after a confirmed send cannot throw; a non-array field fails closed. */
function shapeLedger(data, file) {
  for (const c of data.contacts) {
    if (!c || typeof c !== 'object') throw new Error(`${file} has a non-object contact`);
    for (const k of ['addresses', 'domains', 'messages', 'commitments']) {
      if (c[k] === undefined || c[k] === null) c[k] = [];
      else if (!Array.isArray(c[k])) throw new Error(`${file}: contact ${c.name || '?'} has a non-array ${k}`);
    }
  }
  for (const k of ['reservations']) {
    if (data[k] === undefined || data[k] === null) data[k] = [];
    else if (!Array.isArray(data[k])) throw new Error(`${file}: ${k} is not an array`);
  }
  return data;
}

/** Working ledger; a missing file is an empty ledger (Gmail is the source of truth), a corrupt one fails closed. */
function loadLedger(file = ledgerPath()) {
  if (!fs.existsSync(file)) return { contacts: [], reservations: [] };
  return shapeLedger(readJson(file), file);
}

function loadSeed(file = seedPath()) { return shapeLedger(readJson(file), file); }

/** Addresses and domains of every seeded do-not-contact entry, for other senders (the inbox sentinel). */
function seedDoNotContact(file = seedPath()) {
  return loadSeed(file).contacts.filter((c) => c.doNotContact).flatMap((c) => [...(c.addresses || []), ...(c.domains || [])]);
}

function saveLedger(data, file = ledgerPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function domainMatches(listed, domain) {
  const d = String(listed || '').toLowerCase();
  if (!d || FREE_MAIL.has(d)) return false;
  return domain === d || domain.endsWith(`.${d}`);
}

function matches(contact, key) {
  const addrs = (contact.addresses || []).map(normalizeRecipient).filter(Boolean);
  if (addrs.includes(key)) return true;
  if (!isEmailKey(key)) return false;
  const domain = key.split('@')[1];
  return (contact.domains || []).some((d) => domainMatches(d, domain));
}

function findContacts(contacts, recipients) {
  const out = [];
  const keys = [];
  for (const r of recipients) {
    const key = normalizeRecipient(r);
    if (!key) return { error: `unparseable recipient: ${r} (use an email, <channel>:<handle> such as reddit:user, or a phone number)` };
    keys.push(key);
    for (const c of contacts) if (matches(c, key) && !out.includes(c)) out.push(c);
  }
  return { contacts: out, keys };
}

function textHash(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }

function liveReservations(ledger, now = Date.now()) {
  return (ledger.reservations || []).filter((r) => Date.parse(r.expiresAt) > now);
}

/** Follow explicit address links in either direction, even when contacts overlap out of order. */
function withAliases(ledger, keys) {
  const out = new Set(keys);
  const groups = (ledger.contacts || []).map((c) => (c.addresses || []).map(normalizeRecipient).filter(Boolean));
  let size;
  do {
    size = out.size;
    for (const group of groups) {
      if (group.some((key) => out.has(key))) for (const key of group) out.add(key);
    }
  } while (out.size !== size);
  return [...out];
}

/** Reserve recipient keys from an allowed check until record, release or expiry. Mutates ledger. */
function reserve(ledger, keys, { agent = 'unknown', token, now = Date.now(), ttlMs = reservationTtlMs() } = {}) {
  const t = token || crypto.randomBytes(8).toString('hex');
  ledger.reservations = liveReservations(ledger, now).filter((r) => !keys.includes(r.key));
  const expiresAt = new Date(now + ttlMs).toISOString();
  for (const key of keys) ledger.reservations.push({ key, agent, token: t, at: new Date(now).toISOString(), expiresAt });
  return { token: t, expiresAt };
}

/** Release only reservations matching the supplied token; without a token, only expired ones go. */
function releaseReservations(ledger, keys, token, now = Date.now()) {
  ledger.reservations = (ledger.reservations || []).filter((r) => {
    if (Date.parse(r.expiresAt) <= now) return false;
    return !(token && keys.includes(r.key) && r.token === token);
  });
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
 * Decide. opts: {ackHistory, fetchHistory(addr) -> threads[], messageHash, channelHistory, agent, reservation, now, requireMessageHash} .
 * `history` is only called after the do-not-contact checks pass.
 */
// Owner-only domains ship as SHA-256 hashes (config/dnc-domain-hashes.json) so the public repo names no one.
function hashedDncReason(keys) {
  let entries = [];
  try { entries = JSON.parse(fs.readFileSync(process.env.THUMBGATE_DNC_HASHES || path.join(__dirname, '..', 'config', 'dnc-domain-hashes.json'), 'utf8')).domains || []; } catch { return null; }
  for (const key of keys || []) {
    const at = String(key).lastIndexOf('@');
    if (at < 0) continue;
    const labels = String(key).slice(at + 1).toLowerCase().split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      const parent = labels.slice(i).join('.');
      if (FREE_MAIL.has(parent)) break;
      const h = crypto.createHash('sha256').update(parent).digest('hex');
      const hit = entries.find((e) => e.sha256 === h);
      if (hit) return hit.reason || 'hashed do-not-contact domain';
    }
  }
  return null;
}

async function check(seed, ledger, recipients, opts = {}) {
  if (!recipients.length) return { code: 3, reason: 'FAIL CLOSED: no recipients given (--to is empty).' };
  for (const source of [seed, ledger]) for (const c of source.contacts || []) { c.messages = c.messages || []; c.commitments = c.commitments || []; }
  const all = [...seed.contacts, ...ledger.contacts];
  const found = findContacts(all, recipients);
  if (found.error) return { code: 3, reason: `FAIL CLOSED: ${found.error}` };
  const aliasKeys = withAliases({ contacts: all }, found.keys);
  // Keep the delivery targets unchanged, but check the whole linked history even
  // when older messages live on a separate contact record under another alias.
  const linkedContacts = all.filter((c) => aliasKeys.some((key) => matches(c, key)));
  const dnc = linkedContacts.find((c) => c.doNotContact);
  if (dnc) return { code: 2, reason: `BLOCKED do-not-contact: ${dnc.name} (${dnc.dncReason || 'no reason recorded'})` };

  const hashed = hashedDncReason(found.keys);
  if (hashed) return { code: 2, reason: `BLOCKED do-not-contact: ${hashed}` };

  const messageHash = String(opts.messageHash || '').toLowerCase();
  if (opts.requireMessageHash && !HEX64.test(messageHash)) {
    return { code: 3, reason: 'FAIL CLOSED: pass --message-hash <sha256 of the exact message you will send> so duplicates are caught.' };
  }
  const dup = HEX64.test(messageHash) && linkedContacts.find((c) => c.messages.some((m) => String(m.messageHash || '').toLowerCase() === messageHash));
  if (dup) return { code: 5, reason: `BLOCKED duplicate: this exact message was already sent to ${dup.name}. Never resend it.` };

  const now = opts.now || Date.now();
  const agent = opts.agent || 'unknown';
  const held = liveReservations(ledger, now).find((r) => aliasKeys.includes(r.key) && !(r.token && r.token === opts.reservation) && !(agent !== 'unknown' && r.agent === agent));
  if (held) return { code: 3, reason: `FAIL CLOSED: ${held.key} is reserved by ${held.agent} until ${held.expiresAt} (a send is in flight). Do other work; it frees on record, release or expiry.` };

  // Handles and phones: Gmail cannot see DMs or texts, so the ledger is the history.
  const offEmail = found.keys.filter((k) => !isEmailKey(k));
  const channelHistory = String(opts.channelHistory || '').trim();
  if (offEmail.length && !channelHistory) {
    return { code: 3, reason: `FAIL CLOSED: ${offEmail.join(', ')} is not email. Read the DM/comment/text history on that channel and pass --channel-history <sha256 of what you read>, or --channel-history none if it is empty.` };
  }
  const ledgerPrior = linkedContacts.filter((c) => (c.messages || []).length > 0);
  // Only email contacts have Gmail threads; a handle's or phone's thread id is a DM/text thread Gmail never returns.
  const known = [...new Set(ledgerPrior.flatMap((c) => {
    const ck = (c.addresses || []).map(normalizeRecipient).filter(Boolean);
    const contactIsEmail = (c.domains || []).length > 0 || ck.some(isEmailKey);
    const contactIsOffEmail = ck.some((k) => !isEmailKey(k));
    return c.messages.filter((m) => {
      if (!m.thread) return false;
      if (m.to) { const k = normalizeRecipient(m.to); return Boolean(k && isEmailKey(k)); }
      // Legacy records: an email-only (or domain-only) contact's threads are Gmail threads; a handle/phone-only
      // contact's are not; a linked contact with both keeps Gmail-shaped (hex) thread ids under the check.
      if (!contactIsEmail) return false;
      if (!contactIsOffEmail) return true;
      return /^[0-9a-f]{10,}$/.test(String(m.thread));
    }).map((m) => m.thread);
  }))];

  // A recorded Gmail thread still needs verification on a DM or phone check.
  // Linked mailboxes extend the lookup only, never the delivery targets.
  const emailRecipients = new Set(recipients.filter((r, i) => isEmailKey(found.keys[i])).map(rawMailbox));
  if (known.length) {
    for (const contact of linkedContacts) {
      for (const raw of contact.addresses || []) {
        const key = normalizeRecipient(raw);
        if (key && isEmailKey(key) && aliasKeys.includes(key)) emailRecipients.add(rawMailbox(raw));
      }
    }
  }

  let threads;
  const truncatedFor = [];
  try {
    const perRecipient = [];
    for (const r of emailRecipients) {
      const got = await opts.fetchHistory(normalizeAddress(r), rawMailbox(r));
      if (got && got.truncated) truncatedFor.push(normalizeAddress(r));
      perRecipient.push(...got);
    }
    const byId = new Map(perRecipient.map((t) => [t.id, t]));
    threads = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  } catch (e) {
    return { code: 3, reason: `FAIL CLOSED: could not read Gmail history (${e.message}). Nothing may be sent without it.` };
  }

  const seen = new Set(threads.map((t) => t.id));
  const gone = known.filter((id) => !seen.has(id));
  if (gone.length) {
    return { code: 3, reason: `FAIL CLOSED: the ledger records Gmail thread(s) ${gone.join(', ')} that Gmail did not return (deleted, or searched the wrong account). Resolve before sending.` };
  }

  const channelPrior = offEmail.length > 0 && channelHistory.toLowerCase() !== 'none';
  if (!threads.length && !ledgerPrior.length && !channelPrior) return { code: 0, reason: 'ALLOW (no prior contact in Gmail incl. Trash, none in the ledger)', keys: found.keys };

  const ledgerStable = ledgerPrior.flatMap((c) => c.messages.map((m) => ({ c: c.name, date: m.date, direction: m.direction, subject: m.subject, thread: m.thread, summary: m.summary, messageHash: m.messageHash || '' })));
  // A linked contact (email plus handle/phone) carries DM/text history in the ledger; fold it into the
  // acknowledgement even when the current recipient is the email address (Codex P2 on #6440).
  const linkedOffEmail = linkedContacts.some((c) => (c.addresses || []).map(normalizeRecipient).some((k) => k && !isEmailKey(k)));
  const ledgerInHash = offEmail.length > 0 || linkedOffEmail;
  const hash = ledgerInHash
    ? textHash(JSON.stringify({ gmail: hashThreads(threads), channel: channelHistory.toLowerCase(), ledger: ledgerStable }))
    : hashThreads(threads);
  const notes = ledgerPrior.flatMap((c) => (c.commitments || []).map((x) => `  COMMITMENT (${c.name}): ${x}`));
  if (String(opts.ackHistory || '').toLowerCase() === hash) return { code: 0, reason: `ALLOW (history acknowledged, ${threads.length} thread(s), hash ${hash})`, keys: found.keys };
  const ledgerNotes = ledgerInHash ? ledgerPrior.flatMap((c) => c.messages.map((m) => `  ledger ${m.date} ${m.direction} to ${c.name}: "${m.subject}" ${m.summary || ''}`)) : [];
  if (channelPrior) notes.push(`  channel history hash ${channelHistory.toLowerCase()}: prior contact on that channel`);
  const stale = opts.ackHistory ? '\nYour --ack-history does not match: the history changed or the value is not the one this gate printed.' : '';
  const capped = truncatedFor.length ? '\nMore than ' + MAX_THREADS + ' Gmail threads mention ' + truncatedFor.join(', ') + ': showing the newest ' + MAX_THREADS + ' per recipient; the hash covers exactly those.' : '';
  return {
    code: 4,
    reason: `PRIOR CONTACT, ${threads.length} Gmail thread(s). Read them, make the new message consistent (never a second version of something already sent, never a new promise that contradicts an old one), then re-run with --ack-history ${hash}${stale}${capped}\n${[...summarize(threads), ...ledgerNotes, ...notes].join('\n')}`,
  };
}

const RECORD_FIELDS = ['thread', 'subject', 'sender', 'summary'];

function record(ledger, entry) {
  const addr = normalizeRecipient(entry.to);
  if (!addr) throw new Error('record needs a valid --to');
  const missing = RECORD_FIELDS.filter((f) => !String(entry[f] || '').trim());
  if (missing.length) throw new Error(`record needs ${missing.map((f) => `--${f}`).join(', ')} (history fields)`);
  let c = ledger.contacts.find((x) => (x.addresses || []).map(normalizeRecipient).includes(addr));
  if (!c) {
    const domain = isEmailKey(addr) ? addr.split('@')[1] : null;
    c = { name: entry.name || addr, addresses: [addr], domains: domain && !FREE_MAIL.has(domain) ? [domain] : [], status: 'contacted', doNotContact: false, messages: [], commitments: [] };
    ledger.contacts.push(c);
  }
  // A contact written by hand or by an older version may lack these arrays (trail 2586).
  if (!Array.isArray(c.messages)) c.messages = [];
  if (!Array.isArray(c.commitments)) c.commitments = [];
  c.messages.push({ date: entry.date || new Date().toISOString(), direction: 'sent', subject: entry.subject, thread: entry.thread, sender: entry.sender, summary: entry.summary, messageHash: String(entry.messageHash || '').toLowerCase(), to: addr });
  if (entry.commitment) c.commitments.push(entry.commitment);
  return c;
}

function lockOwnerAlive(lock) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
    if (o.host !== os.hostname()) return true; // another host cannot prove this PID is dead
    process.kill(o.pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

/** Serialize the whole load/modify/save transaction across agents (mkdir lock with owner pid/host). */
async function withLock(fn, file = ledgerPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const ownerFile = path.join(lock, 'owner.json');
  const id = crypto.randomUUID();
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      fs.writeFileSync(ownerFile, JSON.stringify({ id, pid: process.pid, host: os.hostname(), at: new Date().toISOString() }));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        // Recover a dead local owner or abandoned mkdir. Age alone cannot disprove a remote owner.
        if (age > 2000 && !lockOwnerAlive(lock)) fs.rmSync(lock, { recursive: true, force: true });
      } catch { /* raced */ }
      if (Date.now() > deadline) throw new Error('ledger busy: could not take lock');
      await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 30)));
    }
  }
  try { return await fn(); } finally {
    try {
      if (JSON.parse(fs.readFileSync(ownerFile, 'utf8')).id === id) fs.rmSync(lock, { recursive: true });
    } catch { /* no longer ours */ }
  }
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

const USAGE = 'usage: node scripts/outreach-ledger.js check --to <email|channel:handle|phone>[,...] --message-hash SHA256 [--channel-history SHA256|none] [--ack-history HASH] [--agent ID] [--reservation TOKEN]\n'
  + '       node scripts/outreach-ledger.js record --to <...>[,...] --thread ID --subject S --sender FROM --summary TEXT --message-hash SHA256 [--reservation TOKEN] [--commitment TEXT]\n'
  + '       node scripts/outreach-ledger.js release --to <...>[,...] --reservation TOKEN   (abandoned send)';

async function run(o) {
  const cmd = o._[0];
  const valueless = ['to', 'ack-history', 'subject', 'thread', 'sender', 'summary', 'commitment', 'name', 'message-hash', 'channel-history', 'agent', 'reservation'].filter((k) => o[k] === true);
  if (valueless.length) {
    console.error('FAIL CLOSED: --' + valueless.join(', --') + ' needs a value.\n' + USAGE);
    return 3;
  }
  const recipients = splitRecipients(o.to);
  const agent = o.agent || process.env.THUMBGATE_SESSION_AGENT || 'unknown';
  let seed;
  try { seed = loadSeed(); } catch (e) {
    console.error(`FAIL CLOSED: cannot read do-not-contact seed ${seedPath()}: ${e.message}`);
    return 3;
  }
  shapeLedger(seed, seedPath());
  if (cmd === 'check') {
    // The whole check (Gmail read, decision, reservation) runs under the ledger lock.
    return withLock(async () => {
      let ledger;
      try { ledger = loadLedger(); } catch (e) {
        console.error(`FAIL CLOSED: cannot read ledger ${ledgerPath()}: ${e.message}`);
        return 3;
      }
      const r = await check(seed, ledger, recipients, {
        ackHistory: o['ack-history'],
        messageHash: o['message-hash'],
        requireMessageHash: true,
        channelHistory: o['channel-history'],
        agent,
        reservation: o.reservation,
        fetchHistory: async (addr, raw) => fetchHistory(addr, await accessToken(), raw),
      });
      let extra = '';
      if (r.code === 0) {
        const res = reserve(ledger, withAliases(ledger, r.keys), { agent, token: o.reservation });
        extra = `\nRESERVED until ${res.expiresAt}. After the send: node scripts/outreach-ledger.js record ... --reservation ${res.token}. If you do not send: node scripts/outreach-ledger.js release --to ... --reservation ${res.token}.`;
        saveLedger(ledger);
      }
      console.log(r.reason + extra);
      return r.code;
    });
  }
  if (cmd === 'record') {
    const keys = recipients.map(normalizeRecipient);
    if (!recipients.length || keys.some((k) => !k)) throw new Error('record needs valid --to recipient(s): email, <channel>:<handle> or phone');
    // The thread id is what lets a later check prove the message exists in Gmail; a record without it is unverifiable.
    if (!o.thread || !o.subject) throw new Error('record needs --thread (the thread id of the sent message) and --subject');
    if (!HEX64.test(String(o['message-hash'] || '').toLowerCase())) throw new Error('record needs --message-hash <sha256 of the message sent>');
    return withLock(() => {
      const ledger = loadLedger();
      for (const to of recipients) record(ledger, { to, name: recipients.length === 1 ? o.name : undefined, subject: o.subject, thread: o.thread, sender: o.sender, summary: o.summary, commitment: o.commitment, messageHash: o['message-hash'] });
      releaseReservations(ledger, withAliases(ledger, keys), o.reservation);
      saveLedger(ledger);
      console.log(`recorded ${recipients.length} in ${ledgerPath()}`);
      return 0;
    });
  }
  if (cmd === 'release') {
    const keys = recipients.map(normalizeRecipient);
    if (!recipients.length || keys.some((k) => !k) || !o.reservation) throw new Error('release needs --to and --reservation');
    return withLock(() => {
      const ledger = loadLedger();
      releaseReservations(ledger, withAliases(ledger, keys), o.reservation);
      saveLedger(ledger);
      console.log(`released ${keys.length}`);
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
module.exports = { seedDoNotContact, rawMailbox, querySafe, parseArgs, MAX_THREADS, splitRecipients, normalizeAddress, normalizeRecipient, normalizePhone, reserve, releaseReservations, withLock, check, record, findContacts, loadLedger, loadSeed, saveLedger, fetchHistory, historyQuery, hashThreads, ledgerPath, seedPath, main };
