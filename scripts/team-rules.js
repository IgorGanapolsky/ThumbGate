#!/usr/bin/env node
'use strict';
const { cleanLearnedGate, stripLegacyAttribution } = require('./feedback-sanitizer');

/**
 * team-rules.js
 *
 * Team-shared prevention rules on the hosted ThumbGate API, built on the device link from hosted-feedback-sync.js.
 *
 *   Server half  A file-backed team store (team-store.json in the hosted feedback dir): one team per owner, members join
 *                with a single-use invite code, rules are versioned, removals are tombstones so they reach every
 *                machine, and every add / change / removal / override lands in an audit log only the owner can read.
 *                The team is always taken from the caller's membership, never from the request, so one team can not
 *                read or write another's rules.
 *   Client half  `thumbgate team <login|create|invite|join|push|pull|status|audit|leave|remove-member>`. Pulled rules are
 *                written into the local learned-rule store (auto-promoted-gates.json) as gates with origin "team", so
 *                the normal PreToolUse engine enforces them. Pull replaces the team's gates and leaves personal ones alone.
 *
 * Entitlement is decided by the caller (a `planAllows(owner)` function): a Team plan, an operator-granted pilot, or the
 * maintainer. A rule never carries text a secret scanner flags, and only the rule (pattern, message, mode) travels.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const STORE_FILE = 'team-store.json';
const LINK_FILE = 'team-link.json';
const MODES = new Set(['warn', 'deny']);
const MAX_RULES = 500;
const MAX_PATTERN = 300;
const MAX_MESSAGE = 300;
const MAX_AUDIT = 5000;
const MAX_PUSH_ITEMS = 200;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SEATS = 5;
const AUTO_PULL_INTERVAL_MS = 10 * 60 * 1000;

function sha256(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---- Server half ----------------------------------------------------------------------------------------------

function readStore(dir) {
  const raw = readJson(path.join(dir, STORE_FILE), {});
  return { teams: raw.teams || {}, members: raw.members || {}, invites: raw.invites || {}, grants: raw.grants || {} };
}

function writeStore(dir, store) { writeJson(path.join(dir, STORE_FILE), store); }

/** A stable key for a signed-in person: their billing customer when they have one, else their email. */
function memberKeyFor(identity) {
  if (!identity) return null;
  if (identity.customerId) return `c:${identity.customerId}`;
  if (identity.email) return `e:${String(identity.email).trim().toLowerCase()}`;
  if (identity.subjectType === 'admin' || identity.subjectType === 'operator') return `s:${identity.subjectType}`;
  return null;
}

function actorLabel(identity) {
  return String((identity && identity.email) || (identity && identity.customerId) || (identity && identity.subjectType) || 'unknown').slice(0, 120);
}

function detectSecret(text) {
  const value = String(text || '');
  try {
    const { redactText } = require('./secret-scanner');
    if (redactText(value) !== value) return true;
  } catch { /* scanner missing: fall through to the shape check */ }
  return /[A-Za-z0-9_+/=-]{40,}/.test(value);
}

/** The only fields that travel. Returns { ok, rule } or { ok:false, error }. */
function validateRuleInput(input) {
  if (!input || typeof input !== 'object') return { ok: false, error: 'rule_must_be_an_object' };
  const pattern = String(input.pattern || '').trim();
  const message = String(input.message || '').trim();
  const mode = String(input.mode || 'warn').toLowerCase();
  if (!pattern || pattern.length > MAX_PATTERN) return { ok: false, error: 'pattern_missing_or_too_long' };
  if (message.length > MAX_MESSAGE) return { ok: false, error: 'message_too_long' };
  if (!MODES.has(mode)) return { ok: false, error: 'mode_must_be_warn_or_deny' };
  try { new RegExp(pattern, 'i'); } catch { return { ok: false, error: 'pattern_is_not_a_valid_regex' }; }
  if (detectSecret(pattern) || detectSecret(message)) return { ok: false, error: 'secret_detected_in_rule' };
  return { ok: true, rule: { id: `tr_${sha256(pattern.toLowerCase()).slice(0, 16)}`, pattern, message, mode } };
}

// Someone who joined with their email stays in that team once their sign-in opens a paid plan of their own.
function teamFor(store, identity) {
  const byEmail = identity?.customerId && memberKeyFor({ email: identity.email });
  const key = [memberKeyFor(identity), byEmail].find((k) => k && store.members[k]);
  const teamId = key && store.members[key];
  const team = teamId && store.teams[teamId];
  return team ? { key, team, member: team.members[key] } : null;
}

function entitled(store, team, planAllows) {
  if (store.grants[team.ownerKey] && Date.parse(store.grants[team.ownerKey].expiresAt) > Date.now()) return true;
  try { return Boolean(planAllows && planAllows(team.owner)); } catch { return false; }
}

function seatLimit(store, team, seatsFor) {
  const grant = store.grants[team.ownerKey];
  if (grant && Date.parse(grant.expiresAt) > Date.now()) return grant.seats || DEFAULT_SEATS;
  try { return Number(seatsFor && seatsFor(team.owner)) || DEFAULT_SEATS; } catch { return DEFAULT_SEATS; }
}

// Tamper-evident log: every entry carries the hash of the entry before it, so editing, deleting or reordering a
// past entry breaks every hash after it. The owner can record `head` elsewhere to also catch a rewritten tail.
function canonicalEntry(entry) {
  const { hash, ...rest } = entry;
  return JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k]]));
}

function chainHash(prev, entry) {
  return crypto.createHash('sha256').update(`${prev}\n${canonicalEntry(entry)}`).digest('hex');
}

const ALERT_ACTIONS = new Set(['rule_overridden', 'secret_leak_blocked', 'alerts_configured']);
let alertSender = null; // set by tests; otherwise a real HTTPS post

function audit(team, entry, opts = {}) {
  const last = team.audit[team.audit.length - 1];
  const prev = last ? (last.hash || 'legacy') : (team.auditAnchor || 'genesis');
  team.auditSeq = (team.auditSeq || 0) + 1;
  const full = { at: new Date().toISOString(), seq: team.auditSeq, prev, ...entry };
  full.hash = chainHash(prev, full);
  team.audit.push(full);
  if (team.audit.length > MAX_AUDIT) {
    const dropped = team.audit.splice(0, team.audit.length - MAX_AUDIT);
    team.auditAnchor = dropped[dropped.length - 1].hash || 'legacy';
  }
  if (ALERT_ACTIONS.has(entry.action) && opts.alert !== false) sendAlerts(team, full);
}

/** Recompute the chain. Entries written before the chain existed are counted as legacy and skipped. */
function verifyChain(team) {
  let prev = team.auditAnchor || 'genesis';
  let legacy = 0;
  let lastGood = null;
  let lastSeq = null;
  const fail = (e, i) => ({ ok: false, checked: i, legacy, brokenAtSeq: e.seq || null, lastGoodHead: lastGood, head: null });
  for (let i = 0; i < team.audit.length; i += 1) {
    const e = team.audit[i];
    if (!e.hash) {
      // Pre-chain entries may only form a prefix, and a team created with the chain has none.
      if (team.chained || lastGood) return fail(e, i);
      legacy += 1; prev = 'legacy'; continue;
    }
    if (e.prev !== prev || chainHash(e.prev, e) !== e.hash) return fail(e, i);
    if (lastSeq !== null && e.seq !== lastSeq + 1) return fail(e, i);
    prev = e.hash; lastGood = e.hash; lastSeq = e.seq;
  }
  return { ok: true, checked: team.audit.length - legacy, legacy, head: lastGood, tailSeq: lastSeq };
}

/** Does `head` still appear in this log (or is it the anchor)? Used by `team audit --expect-head=<hash>`. */
function containsHead(team, head) {
  return Boolean(head) && (team.auditAnchor === head || team.audit.some((e) => e.hash === head));
}

function validateAlertUrl(value, kind) {
  let u;
  try { u = new URL(String(value || '')); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (host.endsWith('.')) return null;
  if (kind === 'slack') return host === 'hooks.slack.com' && u.pathname.startsWith('/services/') ? u.toString() : null;
  // A generic webhook must be a public DNS name: no IP literals, localhost or internal suffixes.
  if (/^[\d.]+$/.test(host) || host.includes(':') || host === 'localhost' || !host.includes('.') || /\.(local|internal|localhost|lan|home)$/.test(host)) return null;
  return u.toString();
}

const alertText = (v, max = 120) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function alertMessage(team, e0) {
  const e = { ...e0, actor: alertText(e0.actor, 80), machine: alertText(e0.machine, 80), reason: alertText(e0.reason, 200), ruleId: alertText(e0.ruleId, 40) };
  team = { ...team, name: alertText(team.name, 80) };
  const what = e.action === 'secret_leak_blocked' ? 'reported a blocked secret leak (unverified, reported by the member\'s machine)' : e.action === 'alerts_configured' ? 'changed the alert destinations' : `overrode team rule ${e.ruleId}`;
  return `ThumbGate team "${team.name}": ${e.actor}${e.machine ? ` on ${e.machine}` : ''} ${what}${e.reason ? ` (${e.reason})` : ''}.`;
}

const NON_GLOBAL = (() => {
  const net = require('node:net');
  const bl = new net.BlockList();
  for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) bl.addSubnet(a, p, 'ipv4');
  for (const [a, p] of [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) bl.addSubnet(a, p, 'ipv6');
  return bl;
})();

function isPrivateAddress(addr) {
  const net = require('node:net');
  const kind = net.isIP(String(addr || ''));
  if (!kind) return true;
  return NON_GLOBAL.check(String(addr), kind === 6 ? 'ipv6' : 'ipv4');
}

// Resolve at send time, refuse any private result, and connect to the address we checked (no rebinding window).
function pinnedLookup(hostname, options, cb) {
  require('node:dns').lookup(hostname, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    const list = addrs || [];
    if (!list.length || list.some((x) => isPrivateAddress(x.address))) return cb(new Error('private_address'));
    if (options && options.all) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  });
}

function postJson(url, body) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const data = JSON.stringify(body);
      const req = require('node:https').request({ method: 'POST', hostname: u.hostname, path: u.pathname + u.search, timeout: 4000, lookup: pinnedLookup, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); });
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
      req.end(data);
    } catch { resolve(false); }
  });
}

/** Fire and forget; an alert failure never blocks the audited action. Carries ids and labels, never rule text. */
function sendAlerts(team, e) {
  const a = team.alerts;
  if (!a || (!a.slackUrl && !a.webhookUrl)) return;
  const text = alertMessage(team, e);
  const send = alertSender || postJson;
  const jobs = [];
  if (a.slackUrl) jobs.push(send(a.slackUrl, { text }));
  if (a.webhookUrl) jobs.push(send(a.webhookUrl, { event: e.action, team: alertText(team.name, 80), actor: alertText(e.actor, 80), ruleId: e.ruleId ? alertText(e.ruleId, 40) : null, machine: e.machine ? alertText(e.machine, 80) : null, at: e.at, entryHash: e.hash || null, text }));
  Promise.allSettled(jobs).catch(() => {});
}

function publicTeam(team, key, extra = {}) {
  return {
    id: team.id, name: team.name, rev: team.rev, role: team.members[key].role,
    members: Object.keys(team.members).length, rules: Object.values(team.rules).filter((r) => !r.deleted).length, ...extra,
  };
}

function operatorGrant(dir, { ownerKey, owner, seats, days }) {
  const store = readStore(dir);
  const key = ownerKey || memberKeyFor(owner);
  if (!key) return { ok: false, error: 'owner_required' };
  const expiresAt = new Date(Date.now() + Math.max(1, Math.min(Number(days) || 14, 366)) * 86400000).toISOString();
  store.grants[key] = { seats: Math.max(1, Math.min(Number(seats) || DEFAULT_SEATS, 500)), expiresAt, grantedAt: new Date().toISOString() };
  writeStore(dir, store);
  return { ok: true, ownerKey: key, ...store.grants[key] };
}

function createTeam(dir, identity, input = {}, hooks = {}) {
  const key = memberKeyFor(identity);
  if (!key) return { ok: false, status: 401, error: 'not_signed_in' };
  const store = readStore(dir);
  if (store.members[key] || teamFor(store, identity)) return { ok: false, status: 409, error: 'already_in_a_team' };
  const candidate = { ownerKey: key, owner: { customerId: identity.customerId || null, email: identity.email || null, subjectType: identity.subjectType } };
  if (!entitled(store, candidate, hooks.planAllows)) return { ok: false, status: 402, error: 'team_plan_required' };
  const id = `team_${crypto.randomBytes(8).toString('hex')}`;
  const team = {
    id, name: String(input.name || 'My team').trim().slice(0, 80) || 'My team', createdAt: new Date().toISOString(),
    ownerKey: key, owner: candidate.owner, rev: 0, members: { [key]: { role: 'owner', label: actorLabel(identity), joinedAt: new Date().toISOString() } },
    rules: {}, audit: [], chained: true,
  };
  audit(team, { actor: actorLabel(identity), action: 'team_created' });
  store.teams[id] = team;
  store.members[key] = id;
  writeStore(dir, store);
  return { ok: true, team: publicTeam(team, key) };
}

function createInvite(dir, identity, hooks = {}) {
  const store = readStore(dir);
  const ctx = teamFor(store, identity);
  if (!ctx) return { ok: false, status: 404, error: 'no_team' };
  if (ctx.member.role !== 'owner') return { ok: false, status: 403, error: 'owner_only' };
  if (!entitled(store, ctx.team, hooks.planAllows)) return { ok: false, status: 402, error: 'team_plan_required' };
  const now = Date.now();
  for (const [hash, inv] of Object.entries(store.invites)) if (inv.expiresAt <= now) delete store.invites[hash];
  const pending = Object.values(store.invites).filter((inv) => inv.teamId === ctx.team.id).length;
  if (Object.keys(ctx.team.members).length + pending >= seatLimit(store, ctx.team, hooks.seatsFor)) return { ok: false, status: 409, error: 'no_free_seats' };
  const code = `tgteam_${crypto.randomBytes(18).toString('hex')}`;
  store.invites[sha256(code)] = { teamId: ctx.team.id, expiresAt: now + INVITE_TTL_MS, createdAt: now };
  audit(ctx.team, { actor: actorLabel(identity), action: 'invite_created' });
  writeStore(dir, store);
  return { ok: true, code, expiresInDays: INVITE_TTL_MS / 86400000 };
}

function joinTeam(dir, identity, code, hooks = {}) {
  const key = memberKeyFor(identity);
  if (!key) return { ok: false, status: 401, error: 'not_signed_in' };
  const store = readStore(dir);
  if (store.members[key] || teamFor(store, identity)) return { ok: false, status: 409, error: 'already_in_a_team' };
  const hash = sha256(String(code || ''));
  const invite = store.invites[hash];
  if (!invite || invite.expiresAt <= Date.now()) return { ok: false, status: 400, error: 'invalid_or_expired_invite' };
  const team = store.teams[invite.teamId];
  if (!team) return { ok: false, status: 400, error: 'invalid_or_expired_invite' };
  if (!entitled(store, team, hooks.planAllows)) return { ok: false, status: 402, error: 'team_plan_required' };
  if (Object.keys(team.members).length >= seatLimit(store, team, hooks.seatsFor)) return { ok: false, status: 409, error: 'no_free_seats' };
  delete store.invites[hash];
  team.members[key] = { role: 'member', label: actorLabel(identity), joinedAt: new Date().toISOString() };
  store.members[key] = team.id;
  audit(team, { actor: actorLabel(identity), action: 'member_joined' });
  writeStore(dir, store);
  return { ok: true, team: publicTeam(team, key) };
}

function leaveTeam(dir, identity, { removeKey } = {}) {
  const store = readStore(dir);
  const ctx = teamFor(store, identity);
  if (!ctx) return { ok: false, status: 404, error: 'no_team' };
  const target = removeKey || ctx.key;
  if (removeKey && ctx.member.role !== 'owner') return { ok: false, status: 403, error: 'owner_only' };
  if (!ctx.team.members[target]) return { ok: false, status: 404, error: 'no_such_member' };
  if (target === ctx.team.ownerKey) return { ok: false, status: 409, error: 'owner_cannot_leave' };
  const label = ctx.team.members[target].label;
  delete ctx.team.members[target];
  delete store.members[target];
  audit(ctx.team, { actor: actorLabel(identity), action: removeKey ? 'member_removed' : 'member_left', subject: label });
  writeStore(dir, store);
  return { ok: true };
}

/**
 * Apply a member's pushed changes. Each rule carries expectedVersion (0 for new). A rule edited by someone else since then
 * comes back in `conflicts` with the server copy and is not applied. Removal is a tombstone and is owner-or-author only.
 */
function pushRules(dir, identity, payload = {}, hooks = {}) {
  const store = readStore(dir);
  const ctx = teamFor(store, identity);
  if (!ctx) return { ok: false, status: 404, error: 'no_team' };
  if (!entitled(store, ctx.team, hooks.planAllows)) return { ok: false, status: 402, error: 'team_plan_required' };
  const rules = Array.isArray(payload.rules) ? payload.rules : [];
  const removals = Array.isArray(payload.removals) ? payload.removals : [];
  if (rules.length + removals.length > MAX_PUSH_ITEMS) return { ok: false, status: 400, error: 'too_many_items', max: MAX_PUSH_ITEMS };
  const actor = actorLabel(identity);
  // Each applied change is an audit entry, so cap a member at 300 rule-change entries per rolling day. Only changes
  // that apply spend the allowance; unchanged, conflicting and rejected inputs are free, and changes past the cap are rejected. That keeps one member from filling the 5000-entry log and evicting other history.
  let dayChanges = 0;
  for (let i = ctx.team.audit.length - 1; i >= 0; i -= 1) {
    const e = ctx.team.audit[i];
    if (Date.now() - Date.parse(e.at) > 86400000) break;
    if (e.actor === actor && (e.action === 'rule_added' || e.action === 'rule_changed' || e.action === 'rule_removed')) dayChanges += 1;
  }
  let budget = 300 - dayChanges;
  if (budget <= 0 && (rules.length || removals.length)) return { ok: false, status: 429, error: 'rate_limited' };
  const machine = String(payload.machine || '').slice(0, 80);
  const result = { applied: [], unchanged: [], conflicts: [], rejected: [], removed: [] };
  const team = ctx.team;
  const now = new Date().toISOString();
  for (const input of rules) {
    const valid = validateRuleInput(input);
    if (!valid.ok) { result.rejected.push({ error: valid.error }); continue; }
    const incoming = cleanLearnedGate(valid.rule);
    const current = team.rules[incoming.id];
    const expected = Number(input.expectedVersion) || 0;
    if (!current || current.deleted) {
      if (current && current.deleted && expected !== 0 && expected !== current.version) { result.conflicts.push({ id: incoming.id, reason: 'removed_by_teammate', server: cleanLearnedGate(current) }); continue; }
      if (Object.values(team.rules).filter((r) => !r.deleted).length >= MAX_RULES) { result.rejected.push({ id: incoming.id, error: 'team_rule_limit' }); continue; }
      if (budget <= 0) { result.rejected.push({ id: incoming.id, error: 'rate_limited' }); continue; }
      budget -= 1;
      team.rev += 1;
      team.rules[incoming.id] = { ...incoming, version: (current ? current.version : 0) + 1, rev: team.rev, createdBy: actor, createdAt: now, updatedBy: actor, updatedAt: now, deleted: false };
      audit(team, { actor, action: 'rule_added', ruleId: incoming.id, mode: incoming.mode, machine });
      result.applied.push({ id: incoming.id, version: team.rules[incoming.id].version });
      continue;
    }
    if (current.mode === incoming.mode && stripLegacyAttribution(current.message) === incoming.message) { result.unchanged.push({ id: incoming.id, version: current.version }); continue; }
    if (expected !== current.version && !payload.force) { result.conflicts.push({ id: incoming.id, reason: 'changed_by_teammate', server: cleanLearnedGate(current) }); continue; }
    if (budget <= 0) { result.rejected.push({ id: incoming.id, error: 'rate_limited' }); continue; }
    budget -= 1;
    team.rev += 1;
    const before = { mode: current.mode, message: current.message };
    Object.assign(current, { mode: incoming.mode, message: incoming.message, version: current.version + 1, rev: team.rev, updatedBy: actor, updatedAt: now });
    audit(team, { actor, action: 'rule_changed', ruleId: current.id, from: before.mode, to: current.mode, machine });
    result.applied.push({ id: current.id, version: current.version });
  }
  for (const removal of removals) {
    const id = String((removal && removal.id) || '');
    const current = team.rules[id];
    if (!current || current.deleted) { result.rejected.push({ id, error: 'no_such_rule' }); continue; }
    if (ctx.member.role !== 'owner' && current.createdBy !== actor) { result.rejected.push({ id, error: 'owner_or_author_only' }); continue; }
    if (budget <= 0) { result.rejected.push({ id, error: 'rate_limited' }); continue; }
    budget -= 1;
    team.rev += 1;
    Object.assign(current, { deleted: true, version: current.version + 1, rev: team.rev, updatedBy: actor, updatedAt: now });
    audit(team, { actor, action: 'rule_removed', ruleId: id, machine });
    result.removed.push({ id, version: current.version });
  }
  if (result.applied.length || result.removed.length) writeStore(dir, store);
  return { ok: true, rev: team.rev, ...result };
}

/** Everything that changed after `since`, tombstones included, so a removal reaches every machine. */
function pullRules(dir, identity, since, hooks = {}) {
  const store = readStore(dir);
  const ctx = teamFor(store, identity);
  if (!ctx) return { ok: false, status: 404, error: 'no_team' };
  if (!entitled(store, ctx.team, hooks.planAllows)) return { ok: false, status: 402, error: 'team_plan_required' };
  const from = Math.max(0, Number(since) || 0);
  const changes = Object.values(ctx.team.rules).filter((r) => r.rev > from).sort((a, b) => a.rev - b.rev)
    .map((r) => ({ id: r.id, pattern: r.deleted ? undefined : r.pattern, message: stripLegacyAttribution(r.message), mode: r.mode, version: r.version, deleted: Boolean(r.deleted), author: r.createdBy, updatedAt: r.updatedAt }));
  return { ok: true, rev: ctx.team.rev, changes, team: publicTeam(ctx.team, ctx.key) };
}

/** A member reports that they overrode a team rule on their machine. */
function recordOverride(dir, identity, payload = {}, hooks = {}) {
  const store = readStore(dir);
  const ctx = teamFor(store, identity);
  if (!ctx) return { ok: false, status: 404, error: 'no_team' };
  const id = String(payload.ruleId || '');
  if (!ctx.team.rules[id]) return { ok: false, status: 404, error: 'no_such_rule' };
  const reason = String(payload.reason || '').slice(0, 200);
  // Client-asserted: one per member per minute and 100 per member per day, so a loop cannot flood the capped log.
  const who = actorLabel(identity);
  const now = Date.now();
  let lastMs = 0; let day = 0;
  for (let i = ctx.team.audit.length - 1; i >= 0; i -= 1) {
    const e = ctx.team.audit[i];
    const age = now - Date.parse(e.at);
    if (age > 86400000) break;
    if (e.action === 'rule_overridden' && e.actor === who) { day += 1; if (!lastMs) lastMs = Date.parse(e.at); }
  }
  if ((lastMs && now - lastMs < 60000) || day >= 100) return { ok: true, deduped: true };
  audit(ctx.team, { actor: actorLabel(identity), action: 'rule_overridden', ruleId: id, reason: detectSecret(reason) ? '[redacted]' : reason, machine: String(payload.machine || '').slice(0, 80) }, { alert: entitled(store, ctx.team, hooks.planAllows) });
  writeStore(dir, store);
  return { ok: true };
}

/** A member's machine reports that ThumbGate blocked a secret leak. No content is sent, only the fact. */
function recordSecretBlock(dir, identity, payload = {}, hooks = {}) {
  const store = readStore(dir);
  const ctx = teamFor(store, identity);
  if (!ctx) return { ok: false, status: 404, error: 'no_team' };
  // Client-asserted and high volume: at most one entry (and one alert) per member per minute, so a loop cannot flood
  // the owner's channel or push real override entries out of the capped log.
  // They live in their own small ring, never in the audit chain, so they cannot push override entries out of it.
  const actor = actorLabel(identity);
  const signals = ctx.team.signals = ctx.team.signals || [];
  const recent = [...signals].reverse().find((e) => e.actor === actor);
  if (recent && Date.now() - Date.parse(recent.at) < 60000) return { ok: true, deduped: true };
  const signal = { at: new Date().toISOString(), actor, action: 'secret_leak_blocked', gate: String(payload.gate || 'secret-exfiltration').slice(0, 60), machine: String(payload.machine || '').slice(0, 80), reported: 'by member, unverified' };
  signals.push(signal);
  if (signals.length > 200) signals.splice(0, signals.length - 200);
  if (entitled(store, ctx.team, hooks.planAllows)) sendAlerts(ctx.team, signal);
  writeStore(dir, store);
  return { ok: true };
}

/** Owner only: where break-glass overrides and secret-leak blocks are pushed. The URLs are never read back. */
function setAlerts(dir, identity, input = {}, hooks = {}) {
  const store = readStore(dir);
  const ctx = teamFor(store, identity);
  if (!ctx) return { ok: false, status: 404, error: 'no_team' };
  if (ctx.member.role !== 'owner') return { ok: false, status: 403, error: 'owner_only' };
  if (!entitled(store, ctx.team, hooks.planAllows)) return { ok: false, status: 402, error: 'team_plan_required' };
  const next = { ...(ctx.team.alerts || {}) };
  if (input.clear) { delete next.slackUrl; delete next.webhookUrl; }
  if (input.slackUrl !== undefined) {
    const url = validateAlertUrl(input.slackUrl, 'slack');
    if (!url) return { ok: false, status: 400, error: 'invalid_slack_webhook' };
    next.slackUrl = url;
  }
  if (input.webhookUrl !== undefined) {
    const url = validateAlertUrl(input.webhookUrl, 'webhook');
    if (!url) return { ok: false, status: 400, error: 'invalid_webhook_url' };
    next.webhookUrl = url;
  }
  audit(ctx.team, { actor: actorLabel(identity), action: 'alerts_configured', slack: Boolean(next.slackUrl), webhook: Boolean(next.webhookUrl) }); // tells the old destinations
  ctx.team.alerts = next;
  writeStore(dir, store);
  return { ok: true, slack: Boolean(next.slackUrl), webhook: Boolean(next.webhookUrl) };
}

function teamStatus(dir, identity, hooks = {}) {
  const store = readStore(dir);
  const ctx = teamFor(store, identity);
  if (!ctx) return { ok: true, team: null };
  const members = Object.values(ctx.team.members).map((m) => ({ label: m.label, role: m.role, joinedAt: m.joinedAt }));
  return { ok: true, team: publicTeam(ctx.team, ctx.key, { entitled: entitled(store, ctx.team, hooks.planAllows), seats: seatLimit(store, ctx.team, hooks.seatsFor), ...(ctx.member.role === 'owner' ? { alerts: { slack: Boolean(ctx.team.alerts && ctx.team.alerts.slackUrl), webhook: Boolean(ctx.team.alerts && ctx.team.alerts.webhookUrl) } } : {}) }), members: ctx.member.role === 'owner' ? members : undefined };
}

/** Owner only. Newest first. */
function readAudit(dir, identity, { limit = 200, expectHead } = {}) {
  const store = readStore(dir);
  const ctx = teamFor(store, identity);
  if (!ctx) return { ok: false, status: 404, error: 'no_team' };
  if (ctx.member.role !== 'owner') return { ok: false, status: 403, error: 'owner_only' };
  const entries = ctx.team.audit.slice(-Math.max(1, Math.min(Number(limit) || 200, MAX_AUDIT))).reverse();
  return { ok: true, entries, chain: verifyChain(ctx.team), ...(expectHead ? { headKnown: containsHead(ctx.team, expectHead) } : {}) };
}

// ---- Client half ----------------------------------------------------------------------------------------------

function resolveDir(options = {}) { return options.syncDir || process.env.THUMBGATE_SYNC_DIR || path.join(os.homedir(), '.thumbgate'); }
function readLink(options = {}) {
  const link = readJson(path.join(resolveDir(options), LINK_FILE), null);
  return link && typeof link.token === 'string' && link.token ? link : null;
}
// One cursor per destination rule store: a second project on the same machine starts from zero instead of inheriting the first project's.
function pullStateFile(options = {}) {
  return `team-pull-state-${sha256(path.resolve(gatesPath(options))).slice(0, 12)}.json`;
}
function readPullState(options = {}) {
  const raw = readJson(path.join(resolveDir(options), pullStateFile(options)), {});
  return { ...(raw.leavePending && { leavePending: true }), rev: Number(raw.rev) || 0, versions: raw.versions || {}, lastAttemptAt: raw.lastAttemptAt || 0, lastResult: raw.lastResult || null, teamId: raw.teamId || null };
}
function writePullState(state, options = {}) { writeJson(path.join(resolveDir(options), pullStateFile(options)), state); }

async function api(link, method, route, body, options = {}) {
  const base = String(link.baseUrl || options.baseUrl || 'https://thumbgate.ai').replace(/\/+$/, '');
  const res = await (options.fetchImpl || globalThis.fetch)(`${base}${route}`, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${link.token}` },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(options.timeoutMs || 20000),
  });
  let json = {};
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, ok: res.ok, body: json };
}

function gatesPath(options = {}) {
  const dir = options.feedbackDir || require('./feedback-paths').resolveFeedbackDir();
  return path.join(dir, 'auto-promoted-gates.json');
}
function loadLocalGates(options = {}) {
  const data = readJson(gatesPath(options), null);
  return data && Array.isArray(data.gates) ? { ...data, gates: data.gates.map(cleanLearnedGate) } : { version: 1, gates: [], promotionLog: [] };
}

function teamGateFrom(change, teamId) {
  const deny = change.mode === 'deny';
  return {
    id: `team-${change.id}`, scope: 'global', active: true, trigger: 'team', origin: 'team', teamId, teamRuleId: change.id, teamVersion: change.version,
    pattern: change.pattern, action: deny ? 'block' : 'warn', severity: deny ? 'critical' : 'medium',
    ...(deny ? { hardDeny: true } : {}),
    message: `Team rule${change.author ? ` from ${change.author}` : ''}: ${stripLegacyAttribution(change.message || change.pattern)}`,
    occurrences: 1, promotedAt: change.updatedAt || new Date().toISOString(), expiresAt: null, lastFiredAt: null, source: 'team',
  };
}

/** Write a pull into the local learned-rule store: team gates first (so the free cap never hides them), personal ones untouched. */
function applyPull(pull, options = {}) {
  const file = gatesPath(options);
  const scope = { ...options, feedbackDir: path.dirname(file) };
  return require('./file-ledger-lock').withJsonStore(file, write => applyPullLocked(pull, scope, write));
}

function applyPullLocked(pull, options, write) {
  const data = loadLocalGates(options);
  const state = readPullState(options);
  const teamId = pull.team && pull.team.id;
  let personal = data.gates.filter((g) => !(g && g.origin === 'team'));
  let team = data.gates.filter((g) => g && g.origin === 'team' && g.teamId === teamId);
  const stats = { added: 0, updated: 0, removed: 0 };
  if (state.teamId && teamId && state.teamId !== teamId) team = []; // moved teams: drop the old team's rules
  for (const change of pull.changes) {
    const at = team.findIndex((g) => g.teamRuleId === change.id);
    if (change.deleted) { if (at !== -1) { team.splice(at, 1); stats.removed += 1; } delete state.versions[change.id]; continue; }
    const gate = teamGateFrom(change, teamId);
    if (at === -1) { team.push(gate); stats.added += 1; } else { team[at] = gate; stats.updated += 1; }
    state.versions[change.id] = change.version;
  }
  data.gates = [...team, ...personal];
  write(data);
  writePullState({ ...state, rev: pull.rev, teamId, lastAttemptAt: Date.now(), lastResult: 'ok' }, options);
  return stats;
}

/** Remove every team gate from this machine (leaving a team). */
function dropTeamGates(options = {}) {
  const file = gatesPath(options);
  return require('./file-ledger-lock').withJsonStore(file, write => dropTeamGatesLocked({ feedbackDir: path.dirname(file) }, write));
}

function dropTeamGatesLocked(options, write) {
  const data = loadLocalGates(options);
  const before = data.gates.length;
  data.gates = data.gates.filter((g) => !(g && g.origin === 'team'));
  write(data);
  return before - data.gates.length;
}

async function pullFromTeam(options = {}) {
  const link = readLink(options);
  if (!link) return { ok: false, skipped: true, reason: 'not_linked' };
  const state = readPullState(options);
  let res;
  try { res = await api(link, 'GET', `/v1/team/rules?since=${state.rev}`, undefined, options); } catch (err) {
    writePullState({ ...state, lastAttemptAt: Date.now(), lastResult: `network: ${err.message}` }, options);
    return { ok: false, error: 'network', message: err.message };
  }
  if (!res.ok) { writePullState({ ...state, lastAttemptAt: Date.now(), lastResult: `http_${res.status}` }, options); return { ok: false, error: res.body.error || `http_${res.status}`, status: res.status }; }
  // A server that restarted from an older store reports a lower rev: start over from zero.
  if (res.body.rev < state.rev) { writePullState({ ...state, rev: 0, versions: {} }, options); return pullFromTeam(options); }
  const stats = applyPull(res.body, options);
  return { ok: true, rev: res.body.rev, team: res.body.team, ...stats };
}

/** Which local gates may be shared: the person's own, with a pattern, not already from a team, not quarantined. */
function shareableLocalGates(options = {}) {
  return loadLocalGates(options).gates.filter((g) => g && g.origin !== 'team' && g.pattern && g.active !== false && !g.quarantined && !g.condition && (g.action === 'block' || g.action === 'warn'));
}

async function pushToTeam(options = {}) {
  const link = readLink(options);
  if (!link) return { ok: false, skipped: true, reason: 'not_linked' };
  const state = readPullState(options);
  const wanted = options.gateIds && options.gateIds.length ? new Set(options.gateIds) : null;
  const removing = (options.removeIds || []).length > 0;
  if (!wanted && !options.all && !removing) return { ok: false, error: 'choose_rules', hint: 'Pass --gate=<id> (repeatable) or --all. Nothing is shared by default.' };
  const gates = !wanted && !options.all ? [] : shareableLocalGates(options).filter((g) => !wanted || wanted.has(g.id));
  const rules = gates.map((g) => {
    const id = validateRuleInput({ pattern: g.pattern, mode: 'warn' }).rule;
    return { pattern: g.pattern, message: String(g.message || '').replace(/^Auto-promoted [^:]*: /, '').slice(0, MAX_MESSAGE), mode: g.hardDeny || g.action === 'block' ? 'deny' : 'warn', expectedVersion: (id && state.versions[id.id]) || 0 };
  });
  const removals = (options.removeIds || []).map((id) => ({ id }));
  if (!rules.length && !removals.length) return { ok: true, nothing: true };
  let res;
  try { res = await api(link, 'POST', '/v1/team/rules', { rules, removals, machine: os.hostname(), force: Boolean(options.force) }, options); } catch (err) { return { ok: false, error: 'network', message: err.message }; }
  if (!res.ok) return { ok: false, error: res.body.error || `http_${res.status}`, status: res.status };
  // Older servers can echo a legacy rule in either kind of conflict.
  const result = { ok: true, ...res.body };
  if (Array.isArray(result.conflicts)) {
    result.conflicts = result.conflicts.map(c => c?.server ? { ...c, server: cleanLearnedGate(c.server) } : c);
  }
  return result;
}

async function teamLogin(options = {}) {
  const sync = require('./hosted-feedback-sync');
  return sync.loginDevice({ ...options, scope: 'team', linkFile: LINK_FILE, keepPushState: true });
}

/** Fire-and-forget: tell the team's audit log that this machine overrode a team rule. */
function reportOverrideDetached(ruleId, reason) {
  if (!readLink()) return false;
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'team', 'override', ruleId, `--reason=${String(reason || '').slice(0, 200)}`], { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  return true;
}

/** Fire-and-forget: tell the team's audit log (and its alert channels) that this machine blocked a secret leak. */
function reportSecretBlockDetached() {
  if (!readLink()) return false;
  // One spawn per minute per machine, so a looping agent cannot start a process per blocked call.
  const stamp = path.join(resolveDir(), 'team-secret-block.stamp');
  try { if (Date.now() - fs.statSync(stamp).mtimeMs < 60000) return false; } catch { /* first one */ }
  const { spawn } = require('node:child_process');
  const env = {};
  for (const k of Object.keys(process.env)) if (/^(PATH|HOME|USERPROFILE|TMPDIR|TEMP|SystemRoot|THUMBGATE_[A-Z_]+)$/.test(k) && !/KEY|TOKEN|SECRET/.test(k)) env[k] = process.env[k];
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'team', 'secret-block'], { detached: true, stdio: 'ignore', env });
  child.on('error', () => {});
  child.unref();
  try { fs.writeFileSync(stamp, String(Date.now())); } catch { /* best effort */ }
  return true;
}

function autoPullDue(options = {}) {
  if (process.env.THUMBGATE_TEAM_SYNC === '0') return false;
  if (!readLink(options)) return false;
  return Date.now() - readPullState(options).lastAttemptAt >= (options.minIntervalMs ?? AUTO_PULL_INTERVAL_MS);
}

async function teamCommand(argv = [], options = {}) {
  const [sub = 'status', ...rest] = argv;
  const json = rest.includes('--json');
  const say = (text) => process.stdout.write(`${text}\n`);
  const flag = (name) => { const hit = rest.find((a) => a.startsWith(`--${name}=`)); return hit ? hit.slice(name.length + 3) : null; };
  const hasFlag = (name) => rest.includes(`--${name}`);
  const multi = (name) => rest.filter((a) => a.startsWith(`--${name}=`)).map((a) => a.slice(name.length + 3));
  const base = { ...options, ...(flag('base-url') ? { baseUrl: flag('base-url') } : {}) };
  const out = (value, text) => say(json ? JSON.stringify(value) : text);
  const link = readLink(base);
  const needLink = () => { if (!link) { say('Not linked to a team account. Run: thumbgate team login'); return false; } return true; };
  if (sub === 'login') {
    const result = await teamLogin({ ...base, open: !rest.includes('--no-open') });
    out(result, result.ok ? `Linked${result.email ? ` as ${result.email}` : ''}. Next: team create <name>, or team join <invite code>.` : `Link failed: ${result.error}`);
    return result.ok ? 0 : 1;
  }
  if (sub === 'auto') {
    if (!autoPullDue(base)) return 0;
    await pullFromTeam(base);
    return 0;
  }
  if (!needLink()) return 1;
  if (sub === 'create') {
    const res = await api(link, 'POST', '/v1/team/create', { name: rest.find((a) => !a.startsWith('--')) }, base);
    out(res.body, res.ok ? `Team "${res.body.team.name}" created. Invite teammates with: thumbgate team invite` : `Could not create team: ${res.body.error || res.status}${res.body.error === 'team_plan_required' ? ' (Team plan or pilot needed: https://thumbgate.ai/pricing#team-seats. Already bought one? Paste its key on https://thumbgate.ai/dashboard, then run: thumbgate team login)' : ''}`);
    return res.ok ? 0 : 1;
  }
  if (sub === 'invite') {
    const res = await api(link, 'POST', '/v1/team/invite', {}, base);
    out(res.body, res.ok ? `Invite code (single use, ${res.body.expiresInDays} days): ${res.body.code}\nA teammate runs: thumbgate team login && thumbgate team join ${res.body.code}` : `Could not invite: ${res.body.error || res.status}`);
    return res.ok ? 0 : 1;
  }
  if (sub === 'join') {
    const code = rest.find((a) => !a.startsWith('--'));
    if (!code) { say('Usage: thumbgate team join <invite code>'); return 1; }
    const res = await api(link, 'POST', '/v1/team/join', { code }, base);
    if (!res.ok) { out(res.body, `Could not join: ${res.body.error || res.status}`); return 1; }
    const pulled = await pullFromTeam(base);
    out({ ...res.body, pulled }, `Joined "${res.body.team.name}". Pulled ${pulled.added || 0} team rules.`);
    return 0;
  }
  if (sub === 'push') {
    const result = await pushToTeam({ ...base, all: rest.includes('--all'), gateIds: multi('gate'), removeIds: multi('remove'), force: rest.includes('--force') });
    if (result.ok && !result.nothing) await pullFromTeam(base);
    out(result, !result.ok ? `Push failed: ${result.error}${result.hint ? ` (${result.hint})` : ''}` : result.nothing ? 'Nothing to share.' : `Shared: ${result.applied.length} added or changed, ${result.removed.length} removed, ${result.unchanged.length} unchanged, ${result.conflicts.length} conflicts${result.conflicts.length ? ' (a teammate changed them first; pull, then push --force to overwrite)' : ''}, ${result.rejected.length} rejected.`);
    return result.ok ? 0 : 1;
  }
  if (sub === 'pull') {
    const result = await pullFromTeam(base);
    out(result, result.ok ? `Pulled team rules (rev ${result.rev}): ${result.added} added, ${result.updated} updated, ${result.removed} removed.` : `Pull failed: ${result.error}`);
    return result.ok ? 0 : 1;
  }
  if (sub === 'status') {
    const res = await api(link, 'GET', '/v1/team/status', undefined, base);
    const pull = readPullState(base);
    out({ ...res.body, localRev: pull.rev }, !res.ok ? `Status failed: ${res.body.error || res.status}` : res.body.team ? `Team "${res.body.team.name}" (${res.body.team.role}): ${res.body.team.members} members, ${res.body.team.rules} rules, server rev ${res.body.team.rev}, this machine at rev ${pull.rev}. Plan: ${res.body.team.entitled ? 'active' : 'not active'}.` : 'Linked, but not in a team. Run: team create <name> or team join <code>');
    return res.ok ? 0 : 1;
  }
  if (sub === 'audit') {
    const res = await api(link, 'GET', `/v1/team/audit?limit=${flag('limit') || 50}${flag('expect-head') ? `&expect_head=${encodeURIComponent(flag('expect-head'))}` : ''}`, undefined, base);
    if (!res.ok) { out(res.body, `Audit failed: ${res.body.error || res.status}`); return 1; }
    const ch = res.body.chain;
    if (flag('expect-head')) say(res.body.headKnown ? 'The head you saved is still in the history.' : 'The head you saved is NOT in the history (the log was shortened or rewritten, or it aged out of the 5000-entry cap).');
    if (hasFlag('verify') || (ch && !ch.ok)) say(ch && ch.ok ? `Audit chain verified: ${ch.checked} entries, head ${ch.head}. Keep this head to catch a rewritten tail.` : `AUDIT CHAIN BROKEN at entry ${ch && ch.brokenAtSeq}: the history was edited.`);
    out(res.body, res.body.entries.map((e) => `${e.at}  ${e.actor}  ${e.action}${e.ruleId ? ` ${e.ruleId}` : ''}${e.from ? ` ${e.from}->${e.to}` : ''}${e.reason ? ` (${e.reason})` : ''}`).join('\n') || 'No entries.');
    return 0;
  }
  if (sub === 'alerts') {
    const body = hasFlag('clear') ? { clear: true } : {};
    if (flag('slack')) body.slackUrl = flag('slack');
    if (flag('webhook')) body.webhookUrl = flag('webhook');
    const res = await api(link, 'POST', '/v1/team/alerts', body, base);
    out(res.body, res.ok ? `Alerts: Slack ${res.body.slack ? 'on' : 'off'}, webhook ${res.body.webhook ? 'on' : 'off'}. Sent for secret-leak blocks and break-glass overrides.` : `Failed: ${res.body.error || res.status}`);
    return res.ok ? 0 : 1;
  }
  if (sub === 'secret-block') {
    const res = await api(link, 'POST', '/v1/team/secret-block', { gate: 'secret-exfiltration', machine: os.hostname() }, base);
    out(res.body, res.ok ? 'Secret-leak block reported to the team (kept as an unverified signal, outside the audit chain).' : `Failed: ${res.body.error || res.status}`);
    return res.ok ? 0 : 1;
  }
  if (sub === 'override') {
    const ruleId = rest.find((a) => !a.startsWith('--'));
    const res = await api(link, 'POST', '/v1/team/override', { ruleId, reason: flag('reason') || '', machine: os.hostname() }, base);
    out(res.body, res.ok ? 'Override reported to the team audit history.' : `Failed: ${res.body.error || res.status}`);
    return res.ok ? 0 : 1;
  }
  if (sub === 'remove-member') {
    const who = rest.find((a) => !a.startsWith('--'));
    const res = await api(link, 'POST', '/v1/team/leave', { removeKey: who }, base);
    out(res.body, res.ok ? 'Member removed.' : `Failed: ${res.body.error || res.status}`);
    return res.ok ? 0 : 1;
  }
  if (sub === 'leave') {
    const scope = { ...base, feedbackDir: path.dirname(gatesPath(base)) };
    const res = await api(link, 'POST', '/v1/team/leave', {}, scope);
    const state = readPullState(scope);
    if (!res.ok && !(state.leavePending && res.status === 404 && res.body?.error === 'no_team')) {
      out(res.body, `Failed: ${res.body?.error || res.status}`);
      return 1;
    }
    if (res.ok) writePullState({ ...state, leavePending: true }, scope);
    let dropped;
    try { dropped = dropTeamGates(scope); } catch (err) {
      if (err.code !== 'THUMBGATE_LEDGER_BUSY') throw err;
      out({ ok: false, error: 'leave_pending' }, 'Left remotely. Run team leave again to finish removing local team rules.');
      return 1;
    }
    writePullState({ rev: 0, versions: {}, lastAttemptAt: 0, lastResult: 'left', teamId: null }, scope);
    out({ ok: true, dropped }, `Left the team. Removed ${dropped} team rules from this machine.`);
    return 0;
  }
  if (sub === 'logout') {
    try { fs.unlinkSync(path.join(resolveDir(base), LINK_FILE)); } catch { /* none */ }
    out({ ok: true }, 'Unlinked from the team account (team rules stay on this machine until you run team leave).');
    return 0;
  }
  say('Usage: thumbgate team <login|create|invite|join|push|pull|status|audit|alerts|remove-member|leave|logout> [--json]');
  return 1;
}

module.exports = {
  STORE_FILE, LINK_FILE, MAX_RULES, memberKeyFor, validateRuleInput, readStore,
  containsHead, operatorGrant, createTeam, createInvite, joinTeam, leaveTeam, pushRules, pullRules, recordOverride, recordSecretBlock, setAlerts, verifyChain, validateAlertUrl, teamStatus, readAudit,
  _setAlertSender: (fn) => { alertSender = fn; },
  readLink, readPullState, applyPull, dropTeamGates, pullFromTeam, pushToTeam, shareableLocalGates, autoPullDue, teamLogin, teamCommand,
  loadLocalGates, gatesPath, teamGateFrom, reportOverrideDetached, reportSecretBlockDetached, isPrivateAddress,
};
