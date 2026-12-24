'use strict';

/**
 * Contact guard: five pre-send checks for an agent that emails or messages a person. They run BEFORE the tool call.
 *
 *   1. History read. The agent must have reviewed its history with the person (inbox, sent AND trash; or "anywhere")
 *      in the last 24 hours, and the review must list every thread ThumbGate already knows about with them.
 *   2. One agent per contact. Another agent that sent to them in the last 60 minutes holds the contact; a second
 *      agent's send is flagged (refused in block mode) with who sent last and when. After the holder goes quiet the next agent takes over,
 *      once it has read the history (check 1).
 *   3. Owner in the loop. When the person replied and the owner has not seen it (`thumbgate contacts seen`, run in a
 *      terminal), the next send is flagged (refused in block mode).
 *   4. Promises. Open commitments are printed by `contacts review` and the review goes stale when they change. A message
 *      that matches a commitment's `contradictedBy` pattern is flagged (refused in block mode).
 *   5. Do-not-contact is a hard block that THUMBGATE_CONTACT_GUARD=warn (the default) does not soften.
 *
 * ThumbGate only knows what is recorded (`contacts review|inbound|commit`) and what its own hook saw sent. A send made
 * through a tool with no ThumbGate hook is invisible to it.
 *
 * Setting THUMBGATE_CONTACT_GUARD: warn (default: checks 1-4 are advice, the send runs), block (checks 1-4 refuse the send, opt-in), off (everything).
 * Do-not-contact blocks in every mode but off. Everything else, including an unreadable recipient field or store, only advises in warn mode.
 * State: <feedback dir>/contacts.json. Do-not-contact also reads the private outreach seed (THUMBGATE_OUTREACH_SEED or ~/.thumbgate/outreach-seed.json) and config/dnc-domain-hashes.json.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('os');
const crypto = require('node:crypto');

const FILE_NAME = 'contacts.json';
const HOUR = 60 * 60 * 1000;
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com', 'proton.me', 'protonmail.com', 'aol.com']);
const REQUIRED_SOURCES = ['inbox', 'sent', 'trash'];
const RECIPIENT_KEYS = ['to', 'cc', 'bcc', 'recipient', 'recipients', 'to_email', 'toEmail', 'to_address', 'email', 'emails', 'addresses'];
const PHONE_KEYS = ['phone', 'to_number', 'toNumber', 'number'];
// A Slack direct message is addressed by an id, not an address: D... is a DM channel, U... is a person.
const SLACK_KEYS = ['channel', 'channel_id', 'channelId', 'user', 'user_id', 'userId', 'users'];
const SLACK_DM_RE = /^[DU][A-Z0-9]{8,}$/;
const TEXT_KEYS = ['subject', 'body', 'text', 'message', 'content', 'html', 'markdown'];
const LEGACY_SEED = path.join(__dirname, '..', 'config', 'outreach-seed.json');
const hashFile = () => process.env.THUMBGATE_DNC_HASHES || path.join(__dirname, '..', 'config', 'dnc-domain-hashes.json');
// Same resolution order as scripts/outreach-ledger.js: the readable seed is private.
function seedFile() {
  if (process.env.THUMBGATE_OUTREACH_SEED) return process.env.THUMBGATE_OUTREACH_SEED;
  const local = path.join(os.homedir(), '.thumbgate', 'outreach-seed.json');
  return fs.existsSync(local) ? local : LEGACY_SEED;
}

function mode() {
  const m = String(process.env.THUMBGATE_CONTACT_GUARD || 'warn').toLowerCase();
  return m === 'off' || m === 'block' ? m : 'warn';
}
const reviewTtlMs = () => (Number(process.env.THUMBGATE_CONTACT_REVIEW_HOURS) > 0 ? Number(process.env.THUMBGATE_CONTACT_REVIEW_HOURS) : 24) * HOUR;
const holderIdleMs = () => (Number(process.env.THUMBGATE_CONTACT_IDLE_MIN) > 0 ? Number(process.env.THUMBGATE_CONTACT_IDLE_MIN) : 60) * 60 * 1000;

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

const EMAIL_RE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

function normalizeAddress(raw) {
  const m = String(raw || '').match(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/);
  if (!m) return null;
  let [local, domain] = m[0].toLowerCase().split('@');
  local = local.split('+')[0];
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return local ? `${local}@${domain}` : null;
}

function flatten(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return ''; }
}

/** An email address or a phone (tel:digits) as the one identity the store keys on. */
function normalizeContact(raw) {
  const email = normalizeAddress(raw);
  if (email) return email;
  const slack = String(raw || '').trim().replace(/^slack:/i, '');
  if (SLACK_DM_RE.test(slack)) return `slack:${slack}`;
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 7 ? `tel:${digits}` : null;
}

function recipientsOf(toolInput = {}) {
  const out = new Set();
  for (const key of RECIPIENT_KEYS) {
    for (const hit of flatten(toolInput[key]).match(EMAIL_RE) || []) { const a = normalizeAddress(hit); if (a) out.add(a); }
  }
  for (const key of PHONE_KEYS) {
    const digits = flatten(toolInput[key]).replace(/\D/g, '');
    if (digits.length >= 7) out.add(`tel:${digits}`);
  }
  for (const key of SLACK_KEYS) {
    for (const v of [].concat(toolInput[key] == null ? [] : toolInput[key])) {
      const id = String(v).trim();
      if (SLACK_DM_RE.test(id)) out.add(`slack:${id}`);
    }
  }
  return [...out];
}

function threadOf(toolInput = {}) {
  const id = toolInput.threadId || toolInput.thread_id || toolInput.thread;
  if (typeof id === 'string' && id) return id;
  // A draft is sent by its id alone; record what it contains with: thumbgate contacts review --threads draft:<id>
  const draft = toolInput.draftId || toolInput.draft_id || toolInput.draft;
  return typeof draft === 'string' && draft ? `draft:${draft}` : null;
}

function textOf(toolInput = {}) {
  return TEXT_KEYS.map((k) => flatten(toolInput[k])).filter(Boolean).join('\n');
}

/** The tool's own name without the mcp__<server>__ prefix, lowercased. */
function baseName(toolName) {
  const parts = String(toolName || '').toLowerCase().split('__');
  return parts.length >= 3 && parts[0] === 'mcp' ? parts.slice(2).join('__') : parts.join('__');
}

/** Is this call a send, reply or forward to a person? Drafts, schedules and agent-to-agent messages are not. */
function isSend(toolName, toolInput = {}) {
  const base = baseName(toolName);
  // Preparing a draft is not a send; delivering one is.
  const delivers = /(?:^|[_.-])(?:send|reply|forward|post)(?:$|[_.-])/.test(base);
  if (!delivers || /schedul|peer/.test(base) || (/draft/.test(base) && !/send[_.-]?draft|draft[_.-]?send/.test(base))) return false;
  return /mail/.test(String(toolName).toLowerCase()) || recipientsOf(toolInput).length > 0;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

function statePath(feedbackDir) { return path.join(feedbackDir, FILE_NAME); }

function readState(feedbackDir) {
  const file = statePath(feedbackDir);
  if (!fs.existsSync(file)) return { contacts: {}, threads: {}, dncDomains: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { contacts: parsed.contacts || {}, threads: parsed.threads || {}, dncDomains: parsed.dncDomains || {} };
}

function writeState(feedbackDir, state) {
  fs.mkdirSync(feedbackDir, { recursive: true });
  const file = statePath(feedbackDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

/** Read-modify-write under a mkdir lock, so two agents recording at once do not lose an entry. */
function update(feedbackDir, fn) {
  fs.mkdirSync(feedbackDir, { recursive: true });
  const lock = `${statePath(feedbackDir)}.lock`;
  const deadline = Date.now() + 3000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10000) fs.rmdirSync(lock); } catch { /* raced */ }
      if (Date.now() > deadline) throw new Error('contacts store is locked');
    }
  }
  try {
    const state = readState(feedbackDir);
    const result = fn(state);
    writeState(feedbackDir, state);
    return result;
  } finally {
    try { fs.rmdirSync(lock); } catch { /* gone */ }
  }
}

function contactOf(state, addr) {
  if (!state.contacts[addr]) state.contacts[addr] = { address: addr, inbound: [], commitments: [], threads: [], reviews: [] };
  const c = state.contacts[addr];
  c.inbound = c.inbound || []; c.commitments = c.commitments || []; c.threads = c.threads || []; c.reviews = c.reviews || [];
  return c;
}

function addThread(state, c, thread) {
  if (!thread) return;
  if (!c.threads.includes(thread)) c.threads.push(thread);
  state.threads[thread] = [...new Set([...(state.threads[thread] || []), c.address])];
}

const openCommitments = (c) => (c.commitments || []).filter((x) => x.status === 'open');

/** What a history review must have seen: every reply and every open promise. Threads are checked by id. */
function stateHash(c) {
  const basis = {
    inbound: (c.inbound || []).map((i) => [i.at, i.thread || '', i.summary || '']),
    commitments: openCommitments(c).map((x) => [x.id, x.text]),
  };
  return crypto.createHash('sha256').update(JSON.stringify(basis)).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// Do-not-contact
// ---------------------------------------------------------------------------

// A hosted tenant has its own correspondence: the operator's private seed and shipped hashes never apply to it.
const inTenantScope = () => Boolean(require('./feedback-scope').tenantDataScope());

function seedDnc() {
  if (inTenantScope()) return [];
  try {
    const seed = JSON.parse(fs.readFileSync(seedFile(), 'utf8'));
    return (seed.contacts || []).filter((c) => c.doNotContact).map((c) => ({ addresses: c.addresses || [], domains: c.domains || [], reason: c.dncReason || 'seeded do-not-contact' }));
  } catch { return []; }
}

function hashedDnc() {
  if (inTenantScope()) return [];
  try { return JSON.parse(fs.readFileSync(hashFile(), 'utf8')).domains || []; } catch { return []; }
}

/** The reason when this address (or a parent domain) is on the shipped hashed list, else null. Shared with the ledger. */
function hashedDomainReason(addrs) {
  const hashes = hashedDnc();
  if (!hashes.length) return null;
  for (const addr of [].concat(addrs || [])) {
    const at = String(addr).lastIndexOf('@');
    if (at < 0) continue;
    const labels = String(addr).slice(at + 1).toLowerCase().split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      const parent = labels.slice(i).join('.');
      if (FREE_MAIL.has(parent)) break;
      const h = crypto.createHash('sha256').update(parent).digest('hex');
      const hit = hashes.find((e) => e.sha256 === h);
      if (hit) return hit.reason || 'hashed do-not-contact domain';
    }
  }
  return null;
}

function dncReason(state, addr) {
  const own = state.contacts[addr];
  if (own && own.dnc) return own.dnc.reason || 'marked do-not-contact';
  const domain = addr.includes('@') ? addr.split('@')[1] : null;
  const labels = domain ? domain.split('.') : [];
  for (let i = 0; i < labels.length - 1; i++) {
    const parent = labels.slice(i).join('.');
    if (FREE_MAIL.has(parent)) break;
    if (state.dncDomains[parent]) return state.dncDomains[parent].reason || `domain ${parent} is do-not-contact`;
  }
  const hashed = hashedDomainReason(addr);
  if (hashed) return hashed;
  for (const entry of seedDnc()) {
    if (entry.addresses.map(normalizeContact).includes(addr)) return entry.reason;
    for (let i = 0; i < labels.length - 1; i++) {
      const parent = labels.slice(i).join('.');
      if (!FREE_MAIL.has(parent) && entry.domains.includes(parent)) return entry.reason;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Owner and agent operations (also the `thumbgate contacts` CLI)
// ---------------------------------------------------------------------------

const day = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

function dossier(state, c, now) {
  const lines = [`History for ${c.address}:`];
  const dnc = dncReason(state, c.address);
  if (dnc) lines.push(`  DO NOT CONTACT: ${dnc}`);
  if (c.holder) lines.push(`  holder: ${c.holder.agent} (last active ${day(c.holder.at)})`);
  if (c.lastSent) lines.push(`  last send attempt: ${day(c.lastSent.at)} by ${c.lastSent.agent}${c.lastSent.subject ? ` "${c.lastSent.subject}"` : ''}`);
  for (const i of c.inbound) lines.push(`  reply ${day(i.at)}${i.thread ? ` [thread ${i.thread}]` : ''}: ${i.summary || '(no summary)'}${i.seenAt ? '' : '  <- NOT SEEN BY THE OWNER'}`);
  for (const x of openCommitments(c)) lines.push(`  open promise ${x.id}: ${x.text}`);
  lines.push(`  known threads: ${c.threads.length ? c.threads.join(', ') : 'none'}`);
  return lines.join('\n');
}

/** Record that the history was read. Fails when it is incomplete, so the agent cannot claim a partial read. */
function review({ feedbackDir, to, sources = [], threads = [], agent = '', noneFound = false, now = Date.now() }) {
  const addrs = (Array.isArray(to) ? to : [to]).map(normalizeContact).filter(Boolean);
  if (!addrs.length) return { ok: false, message: 'No valid recipient. Use --to person@example.com.' };
  const got = new Set(sources.map((s) => String(s).toLowerCase()));
  const all = got.has('anywhere') || got.has('all');
  const missing = all ? [] : REQUIRED_SOURCES.filter((s) => !got.has(s));
  if (missing.length) return { ok: false, message: `The review must cover inbox, sent and trash (or "anywhere"). Missing: ${missing.join(', ')}. Search them, then run it again with --sources inbox,sent,trash.` };
  return update(feedbackDir, (state) => {
    // Check every recipient before changing anything, so a refusal leaves no partial review behind.
    for (const addr of addrs) {
      const c = contactOf({ contacts: { ...state.contacts }, threads: state.threads }, addr);
      const unlisted = c.threads.filter((t) => !threads.includes(t));
      if (unlisted.length) return { ok: false, message: `The review is incomplete: ThumbGate already knows ${addr} from thread${unlisted.length > 1 ? 's' : ''} ${unlisted.join(', ')}, which you did not list. Open ${unlisted.length > 1 ? 'them' : 'it'}, then run the review again with --threads including ${unlisted.length > 1 ? 'them' : 'it'}.` };
      if (!threads.length && !c.threads.length && !noneFound) return { ok: false, message: `List the thread ids your searches found for ${addr} (--threads id1,id2). If inbox, sent and trash really hold nothing from or to them, say so with --none-found: that is your word that you searched all three.` };
    }
    const out = [];
    for (const addr of addrs) {
      const c = contactOf(state, addr);
      for (const t of threads) addThread(state, c, t);
      c.reviews.push({ at: now, agent, attested: true, sources: [...got], threads: [...new Set(threads)], stateHash: stateHash(c) });
      c.reviews = c.reviews.slice(-5);
      out.push(dossier(state, c, now));
    }
    return { ok: true, message: out.join('\n\n') };
  });
}

function recordInbound({ feedbackDir, to, thread = '', summary = '', at = Date.now() }) {
  const addr = normalizeContact(to);
  if (!addr) return { ok: false, message: 'No valid address.' };
  return update(feedbackDir, (state) => {
    const c = contactOf(state, addr);
    c.inbound.push({ at, thread, summary: String(summary).slice(0, 300), seenAt: null });
    addThread(state, c, thread);
    return { ok: true, message: `Recorded a reply from ${addr}. The next send is refused until the owner runs: thumbgate contacts seen --to ${addr}` };
  });
}

/** Owner only: the person has read the replies. The CLI refuses to run this without a terminal. */
function ownerSeen({ feedbackDir, to, now = Date.now() }) {
  const addr = normalizeContact(to);
  if (!addr) return { ok: false, message: 'No valid address.' };
  return update(feedbackDir, (state) => {
    const c = contactOf(state, addr);
    let n = 0;
    for (const i of c.inbound) if (!i.seenAt) { i.seenAt = now; n++; }
    return { ok: true, message: `Marked ${n} repl${n === 1 ? 'y' : 'ies'} from ${addr} as seen.` };
  });
}

function addCommitment({ feedbackDir, to, text, contradictedBy = [], blocksAll = false, agent = '', now = Date.now() }) {
  const addr = normalizeContact(to);
  if (!addr || !text) return { ok: false, message: 'Need --to and --text.' };
  // Literal case-insensitive phrases, never RegExp: CLI `--contradicted-by` must not be a regex-injection/ReDoS sink.
  const phrases = (Array.isArray(contradictedBy) ? contradictedBy : [])
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  return update(feedbackDir, (state) => {
    const c = contactOf(state, addr);
    const id = `c${c.commitments.length + 1}`;
    c.commitments.push({ id, text: String(text).slice(0, 300), status: 'open', at: now, by: agent, contradictedBy: phrases, blocksAll: Boolean(blocksAll) });
    return { ok: true, id, message: `Recorded promise ${id} to ${addr}: ${text}` };
  });
}

function completeCommitment({ feedbackDir, to, id }) {
  const addr = normalizeContact(to);
  return update(feedbackDir, (state) => {
    const x = addr && state.contacts[addr] && state.contacts[addr].commitments.find((k) => k.id === id);
    if (!x) return { ok: false, message: 'No such promise.' };
    x.status = 'done';
    return { ok: true, message: `Promise ${id} closed.` };
  });
}

/** Marking someone do-not-contact is always allowed, for anyone. Lifting it is a file edit by the owner. */
function setDoNotContact({ feedbackDir, to, domain, reason = '' }) {
  return update(feedbackDir, (state) => {
    if (domain) state.dncDomains[String(domain).toLowerCase()] = { reason: reason || 'marked do-not-contact' };
    else {
      const addr = normalizeContact(to);
      if (!addr) return { ok: false, message: 'No valid address.' };
      contactOf(state, addr).dnc = { reason: reason || 'marked do-not-contact' };
    }
    return { ok: true, message: 'Marked do-not-contact.' };
  });
}

/** Owner only: drop the current holder so another agent can take over now. */
function release({ feedbackDir, to }) {
  const addr = normalizeContact(to);
  return update(feedbackDir, (state) => {
    if (addr && state.contacts[addr]) delete state.contacts[addr].holder;
    return { ok: true, message: `Released ${addr}.` };
  });
}

// ---------------------------------------------------------------------------
// The pre-send check
// ---------------------------------------------------------------------------

function deny(id, message, extra = {}) {
  return { decision: 'deny', gate: `contact-guard:${id}`, message, severity: 'critical', reasoning: [], ...extra };
}

function checkOne({ state, addr, agent, text, now, thread }) {
  const c = state.contacts[addr] || contactOf({ contacts: {}, threads: {} }, addr);
  const hold = dncReason(state, addr);
  if (hold) return deny('do-not-contact', `${addr} is do-not-contact (${hold}). No agent may contact them; the owner replies by hand. Leave this send out.`, { alwaysBlock: true });

  const h = c.holder;
  if (h && h.agent !== agent && now - h.at < holderIdleMs()) {
    return deny('other-agent', `Another agent (${h.agent}) is working with ${addr}: it was last active ${day(h.at)}${c.lastSent ? `, and the last send attempt was ${day(c.lastSent.at)} by ${c.lastSent.agent}${c.lastSent.subject ? ` ("${c.lastSent.subject}")` : ''}` : ''}. Two agents writing to one person is how a reader ends up with three unrelated emails. Hand the work to that agent, or wait until it has been quiet for ${Math.round(holderIdleMs() / 60000)} minutes. The owner can free the contact now with: thumbgate contacts release --to ${addr}`);
  }

  const unseen = c.inbound.filter((i) => !i.seenAt);
  if (unseen.length) {
    const last = unseen[unseen.length - 1];
    return deny('unseen-reply', `${addr} replied ${day(last.at)}${last.summary ? ` ("${last.summary}")` : ''} and the owner has not seen it. Do not send until the owner has read it and runs, in a terminal: thumbgate contacts seen --to ${addr}`);
  }

  const last = c.reviews[c.reviews.length - 1];
  if (!last || now - last.at > reviewTtlMs()) {
    return deny('no-history-read', `You have not read your history with ${addr} (inbox, sent and trash)${last ? ` since ${day(last.at)}` : ''}. Search all three, then run: thumbgate contacts review --to ${addr} --sources inbox,sent,trash --threads <every thread id you found>`);
  }
  if (last.agent && agent && last.agent !== agent) {
    return deny('no-history-read', `The last history review of ${addr} was done by ${last.agent}, not by you. Reading the history yourself is what keeps two agents from contradicting each other: thumbgate contacts review --to ${addr} --sources inbox,sent,trash --threads <every thread id you found>`);
  }
  if (c.lastSent && c.lastSent.agent !== agent && last.at <= c.lastSent.at) {
    return deny('no-history-read', `${c.lastSent.agent} wrote to ${addr} after the last history review (${day(last.at)}). Taking over means reading the history yourself: thumbgate contacts review --to ${addr} --sources inbox,sent,trash --threads <every thread id you found>`);
  }
  const unlisted = c.threads.filter((t) => !last.threads.includes(t));
  if (unlisted.length || last.stateHash !== stateHash(c)) {
    return deny('history-changed', `The history with ${addr} changed since you read it (${unlisted.length ? `thread ${unlisted.join(', ')} is new to the review` : 'a reply or a promise was added'}). Read it again: thumbgate contacts review --to ${addr} --sources inbox,sent,trash --threads <every thread id>`);
  }

  const lowerText = String(text || '').toLowerCase();
  for (const x of openCommitments(c)) {
    const hit = x.blocksAll || (x.contradictedBy || []).some((p) => {
      const needle = String(p || '').trim().toLowerCase();
      return Boolean(needle) && lowerText.includes(needle);
    });
    if (hit) {
      return deny('contradicts-promise', `This message to ${addr} contradicts an open promise (${x.id}: ${x.text}). Rewrite it to keep the promise. If the promise is over, the person who made it closes it: thumbgate contacts commit-done --to ${addr} --id ${x.id}`);
    }
  }
  return null;
}

const AGENT_ENV = ['THUMBGATE_AGENT_ID', 'THUMBGATE_SESSION_AGENT', 'CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'GEMINI_SESSION_ID'];

/** Who is calling: the host's session id, else the first supported agent variable. Empty when it cannot be told. */
function agentIdentity(sessionId = '') {
  if (sessionId) return String(sessionId);
  for (const name of AGENT_ENV) if (process.env[name]) return String(process.env[name]);
  return '';
}

// When the store or the recipient cannot be read, the shipped hashes and the private seed can still judge every address
// in the call (also ones in fields the guard does not know), so a do-not-contact person is not reached through an unknown field that holds a plain address.
function staticDoNotContact(toolInput, known = [], state = null) {
  const found = new Set(known.filter(Boolean));
  let json = '';
  try { json = JSON.stringify(toolInput) || ''; } catch { /* unserialisable input has no scannable text */ }
  for (const m of json.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || []) { const n = normalizeContact(m); if (n) found.add(n); }
  for (const addr of found) {
    const hold = dncReason(state || { contacts: {}, dncDomains: {} }, addr);
    if (hold) return deny('do-not-contact', `${addr} is do-not-contact (${hold}). No agent may contact them; the owner replies by hand. Leave this send out.`, { alwaysBlock: true });
  }
  return null;
}

/**
 * Check one tool call before it runs. Returns a deny result, or null to let it through. An allowed send is recorded
 * (last sent, holder, thread) when record is true. A check that refuses names the exact command that fixes it.
 */
function evaluate({ feedbackDir, toolName, toolInput = {}, sessionId = '', now = Date.now(), record = true }) {
  if (mode() === 'off' || !feedbackDir || !toolName || !isSend(toolName, toolInput)) return null;
  const agent = agentIdentity(sessionId);
  let state;
  try { state = readState(feedbackDir); } catch {
    const known = staticDoNotContact(toolInput, recipientsOf(toolInput));
    if (known) return known;
    return deny('store-unreadable', `ThumbGate cannot read ${statePath(feedbackDir)}. Stop and tell the owner: the file holds do-not-contact entries, so do not move it aside. The owner repairs it in a terminal.`);
  }
  const thread = threadOf(toolInput);
  let addrs = recipientsOf(toolInput);
  // A reply's implicit correspondent counts even when explicit CC/BCC recipients are present. A forward does not
  // deliver to the original correspondents, so they are not checked or claimed.
  const isForward = /forward/.test(baseName(toolName));
  if (thread && !isForward) {
    // A reply goes to the thread's correspondent whatever CC/BCC says, so the thread must be one ThumbGate knows.
    if (!(state.threads[thread] || []).length) {
      const known = staticDoNotContact(toolInput, addrs, state);
      if (known) return known;
      return deny('unknown-recipient', `ThumbGate cannot tell who thread ${thread} goes to. Record it first: thumbgate contacts review --to person@example.com --sources inbox,sent,trash --threads ${thread}`);
    }
    addrs = [...new Set([...addrs, ...state.threads[thread]])];
  }
  if (!addrs.length) {
    const known = staticDoNotContact(toolInput, [], state);
    if (known) return known;
    return deny('unknown-recipient', `ThumbGate cannot tell who this goes to${thread ? ` (${thread} is not recorded)` : ''}. Name the recipient in the call, or record the thread or draft first: thumbgate contacts review --to person@example.com --sources inbox,sent,trash --threads ${thread || '<thread id>'}`);
  }
  const text = textOf(toolInput);
  // Hard blocks win over every soft refusal, whichever recipient they belong to.
  const judge = (st) => {
    let first = null;
    for (const addr of addrs) {
      const refusal = checkOne({ state: st, addr, agent, text, now, thread });
      if (refusal && refusal.alwaysBlock) return refusal;
      if (refusal && !first) first = refusal;
    }
    return first;
  };
  if (!agent) {
    // No identity: nobody can own a contact. A hard block (do-not-contact) still wins over this refusal.
    const hard = judge(state);
    if (hard && hard.alwaysBlock) return hard;
    return deny('unknown-agent', 'ThumbGate cannot tell which agent is sending, so it cannot give anyone ownership of a contact (two agents would share one name). Set THUMBGATE_AGENT_ID to a name unique to this agent session, then send again.');
  }
  if (!record) return judge(state);
  // Validate and claim the contact in one locked transaction, so two agents sending at once cannot both pass.
  try {
    return update(feedbackDir, (s) => {
      const refusal = judge(s);
      // In warn mode a soft refusal is advice: the send goes ahead, so it is recorded like any other.
      if (refusal && (refusal.alwaysBlock || mode() !== 'warn')) return refusal;
      for (const addr of addrs) {
        const c = contactOf(s, addr);
        c.lastSent = { at: now, agent, subject: String(toolInput.subject || '').slice(0, 120), tool: String(toolName) };
        c.holder = { agent, at: now };
        if (!isForward) addThread(s, c, thread);
        const r = c.reviews[c.reviews.length - 1];
        if (r && thread && !isForward && !r.threads.includes(thread)) r.threads.push(thread);
      }
      return refusal;
    });
  } catch {
    return deny('store-unreadable', `ThumbGate could not record this send in ${statePath(feedbackDir)} (locked or unwritable), so it cannot tell whether another agent is writing to the same person. Try again in a moment.`);
  }
}

/**
 * Where the contact store lives. One operator has one correspondence, however many worktrees or agents run, so the
 * default is the user's own ~/.thumbgate, not the checkout. THUMBGATE_CONTACTS_DIR overrides it. Tests and an explicit
 * THUMBGATE_FEEDBACK_DIR keep the feedback directory so they stay hermetic.
 */
function contactsDir(cwd) {
  const { resolveFeedbackDir } = require('./feedback-paths');
  // A hosted account keeps its own correspondence: the authenticated tenant scope always wins.
  if (require('./feedback-scope').tenantDataScope()) return resolveFeedbackDir({ cwd });
  if (process.env.THUMBGATE_CONTACTS_DIR) return process.env.THUMBGATE_CONTACTS_DIR;
  if (process.env.THUMBGATE_FEEDBACK_DIR || process.env.NODE_TEST_CONTEXT) return resolveFeedbackDir({ cwd });
  return path.join(os.homedir(), '.thumbgate');
}

/** The hook's pre-check. It only reads (record: false); recordAllowed notes the send once every gate has let it through. */
function evaluateForHook(input = {}, { record = false } = {}) {
  try {
    return evaluate({
      record,
      feedbackDir: contactsDir(input.cwd || (Array.isArray(input.workspace_roots) && input.workspace_roots[0]) || process.cwd()),
      toolName: input.tool_name || input.toolName || '',
      toolInput: input.tool_input || input.toolInput || {},
      sessionId: input.session_id || input.sessionId || input.conversation_id || '',
    });
  } catch { return null; }
}

/** Note a send that every gate allowed: last send attempt, holder, thread. Never throws. */
function recordAllowed(input = {}) {
  return evaluateForHook(input, { record: true });
}

// ---------------------------------------------------------------------------
// CLI: thumbgate contacts <review|inbound|commit|commit-done|show|dnc|seen|release>
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true; else { out[key] = next; i++; }
  }
  return out;
}
const list = (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);

const USAGE = `thumbgate contacts <command> --to person@example.com
  review      --sources inbox,sent,trash --threads id1,id2 [--none-found]   record that you read the history (prints it)
  inbound     --thread id --summary "..."                    record that the person replied
  commit      --text "..." [--contradicted-by "phrase1|phrase2"] [--blocks-all]   record a promise to them
  commit-done --id c1                                        close a promise
  show                                                       print what ThumbGate knows
  dnc         [--reason "..."] | --domain example.com        mark do-not-contact
  seen        (owner, terminal only)                         the owner has read the replies
  release     (owner, terminal only)                         free the contact from its holder`;

function runCli(argv, { cwd = process.cwd(), isTTY = Boolean(process.stdin.isTTY), log = console.log } = {}) {
  const [cmd, ...rest] = argv;
  const args = parseArgs(rest);
  const feedbackDir = contactsDir(cwd);
  const agent = agentIdentity();
  const to = typeof args.to === 'string' ? args.to : '';
  let result;
  if (cmd === 'review') result = review({ feedbackDir, to: to.split(','), sources: list(args.sources), threads: list(args.threads), agent, noneFound: args['none-found'] === true });
  else if (cmd === 'inbound') result = recordInbound({ feedbackDir, to, thread: typeof args.thread === 'string' ? args.thread : '', summary: typeof args.summary === 'string' ? args.summary : '' });
  else if (cmd === 'commit') result = addCommitment({ feedbackDir, to, text: typeof args.text === 'string' ? args.text : '', contradictedBy: typeof args['contradicted-by'] === 'string' ? args['contradicted-by'].split('|').filter(Boolean) : [], blocksAll: args['blocks-all'] === true, agent });
  else if (cmd === 'commit-done') result = completeCommitment({ feedbackDir, to, id: typeof args.id === 'string' ? args.id : '' });
  else if (cmd === 'dnc') result = setDoNotContact({ feedbackDir, to, domain: typeof args.domain === 'string' ? args.domain : '', reason: typeof args.reason === 'string' ? args.reason : '' });
  else if (cmd === 'show') {
    const addr = normalizeContact(to);
    const state = readState(feedbackDir);
    result = addr ? { ok: true, message: dossier(state, contactOf(state, addr), Date.now()) } : { ok: false, message: 'Need --to.' };
  } else if (cmd === 'seen' || cmd === 'release') {
    if (!isTTY) { log(`thumbgate contacts ${cmd}: refused. This is the owner's step: run it yourself in a terminal. An agent cannot do it for you.`); return 1; }
    result = cmd === 'seen' ? ownerSeen({ feedbackDir, to }) : release({ feedbackDir, to });
  } else { log(USAGE); return cmd ? 1 : 0; }
  log(result.message);
  return result.ok ? 0 : 1;
}

module.exports = {
  FILE_NAME, contactsDir, normalizeContact, normalizeAddress, recipientsOf, isSend, review, recordInbound, ownerSeen, addCommitment, completeCommitment,
  setDoNotContact, release, evaluate, evaluateForHook, recordAllowed, hashedDomainReason, mode, runCli, readState,
};
