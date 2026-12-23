'use strict';

/**
 * One plain upgrade line on a real block: once the install has more learned rules than Free keeps active
 * (the cap is hit), or, under the cap, on the first real deny ThumbGate makes on the machine (the moment it
 * just proved its value; from the second stop on, the line leads with the count). At most once per 7 days.
 * Under the cap the line says the check that fired stays free, so it never implies the block needs Pro.
 * Under the cap a first warning shows it too (flagged, never counted as a stop).
 *
 * Shape: "ThumbGate just stopped <what>. You have N useful checks; Free keeps 3 active. Pro keeps all N active - https://thumbgate.ai/checkout/pro?utm_source=cli&... | Protecting a whole team? Team is $24/user/month, 2 seats minimum - https://thumbgate.ai/pricing?...#team-seats"
 *
 * The link carries a scheme so terminals make it clickable, and it opens the checkout page (one click
 * to Stripe) instead of /pricing (two). Each showing sends a `first_block_upsell_shown` ping so the
 * activated -> shown -> checkout funnel has a denominator.
 * See docs/decisions/2026-11-24-revenue-funnel-activation.md.
 *
 * Channel: a PreToolUse hook is never a TTY (stdin and stdout are pipes), so the line is not printed.
 * It rides in the hook JSON's top-level `systemMessage`, which the host shows to the person and
 * never feeds to the model. `permissionDecisionReason` (what the model reads) is left unchanged.
 * The upsell part never writes to stdout or stderr; only the Pro value ask at the end of this file does.
 *
 * Never shown: under the free rule cap, in CI, with THUMBGATE_NO_UPSELL=1, to a paying or licensed install, to the owner's
 * own machine, or when the once-per-7-days state cannot be written.
 * What was stopped is a fixed phrase per gate id, never the command, so no secret can leak into it.
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const UPSELL_BASE_URL = 'https://thumbgate.ai/checkout/pro';
const PRICING_URL = `${UPSELL_BASE_URL}?utm_source=cli&utm_medium=first_block&utm_campaign=first_block_upsell`;

// Which install channel the link came from, as a fixed tag in utm_term (never a path or an id). Claude Code
// sets CLAUDE_PLUGIN_ROOT for a plugin's hooks, so the server-side checkout-view count tells a click from the
// plugin apart from an npm install with no usage ping and no change to telemetry opt-in.
const PLUGIN_CHANNEL = 'claude_code_plugin';

function upsellChannel(env = process.env) {
  return env && env.CLAUDE_PLUGIN_ROOT ? PLUGIN_CHANNEL : null;
}

function upsellUrl(gateId, env = process.env) {
  const safeGate = String(gateId || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
  const base = safeGate && STOPPED_PHRASES[safeGate] ? `${PRICING_URL}&utm_content=${safeGate}` : PRICING_URL;
  const channel = upsellChannel(env);
  return channel ? `${base}&utm_term=${channel}` : base;
}
const STATE_FILE = 'first-block-upsell.json';
// An install under the learned-rule cap hears the line on its first real deny (value just proven)...
const FIRST_SHOW_BLOCKS = 1;
// ...and from this many stops on, the line leads with the count of calls ThumbGate has stopped.
const PROOF_BLOCKS = 2;
const CI_VARS = ['CI', 'GITHUB_ACTIONS', 'TRAVIS', 'CIRCLECI', 'JENKINS_URL', 'GITLAB_CI', 'CODEBUILD_BUILD_ID'];

const STOPPED_PHRASES = {
  'secret-exfiltration': 'a secret being sent out of your machine',
  'force-push': 'a force push',
  'git-reset-hard': 'a hard reset that would discard your work',
  'git-clean-force': 'a forced clean that would delete untracked files',
  'rm-rf-home-or-root': 'a recursive delete of your home or root folder',
  'db-drop-table-production': 'a production table drop',
  'security-vuln-scan': 'code with a critical security finding',
  'slopsquat-guard': 'an install of a package name that looks made up',
  'learned-lesson': 'a repeat of a mistake you told ThumbGate about',
  'tg-sec-persistence': 'a shell or startup persistence change',
  'tg-sec-infra-destroy': 'an infrastructure destroy command',
  'tg-sec-root-delete': 'a recursive delete of a critical folder',
  'tg-sec-cloud-delete': 'a cloud resource delete',
  'tg-sec-cluster-delete': 'a cluster or namespace delete',
  'tg-sec-history-rewrite': 'a destructive git history rewrite',
  'tg-sec-credential-read': 'a credential or secret read',
  'tg-sec-env-dump': 'an environment secret dump',
  'tg-sec-sql-drop-column': 'a SQL column or table drop',
  'tg-sec-agent-self-unblock': 'an agent attempt to bypass its own gate',
};
const DEFAULT_PHRASE = 'a risky tool call';

// The person's own thumbs-down paying off is the moment that shows ThumbGate learned something, so say it was theirs.
const TAUGHT_PHRASE = 'a command you gave a thumbs-down';

function taughtByPerson(gateId) {
  if (!String(gateId || '').startsWith('auto-')) return false;
  try {
    return require('./auto-promote-gates').loadAutoGates().gates.some((g) => g.id === gateId && Number(g.humanCount) > 0);
  } catch { return false; }
}

function stoppedPhrase(gateId) {
  return STOPPED_PHRASES[gateId] || (taughtByPerson(gateId) ? TAUGHT_PHRASE : DEFAULT_PHRASE);
}

// How many learned rules this install has saved. The Pro line is about this number, so a free built-in block
// (force-push, secrets) on an install under the cap never shows it.
function learnedRuleCount() {
  try {
    const gates = require('./auto-promote-gates').loadAutoGates().gates;
    return Array.isArray(gates) ? gates.length : 0;
  } catch { return 0; }
}

function freeCap() {
  try { return require('./rate-limiter').FREE_TIER_MAX_GATES || 3; } catch { return 3; }
}

// Second offer on the same line: the Team seat picker on /pricing (the one Team path; the checkout page then keeps
// the seat count). Fixed text and a fixed link, so nothing from the command or the machine reaches it. No trial is
// promised here: /pricing states the current Team terms.
const TEAM_URL = 'https://thumbgate.ai/pricing?utm_source=cli&utm_medium=first_block&utm_campaign=first_block_team#team-seats';

function teamSentence() {
  let unit = 24;
  let min = 2;
  try { const offer = require('./commercial-offer'); unit = offer.TEAM_MONTHLY_PRICE_DOLLARS || unit; min = offer.TEAM_MIN_SEATS || min; } catch { /* keep defaults */ }
  return `Protecting a whole team? Team is $${unit}/user/month, ${min} seats minimum - ${TEAM_URL}`;
}

function proPrice() {
  try { return require('./commercial-offer').PRO_MONTHLY_PRICE_DOLLARS || 19; } catch { return 19; }
}

// Over the learned-rule cap: "You have N useful checks; Free keeps 3 active." Under it, say plainly that the
// check that just fired stays free, then what Pro adds (the proOnly list in config/product-facts.json).
function buildLine(gateId, kind = 'deny', count = learnedRuleCount(), blocksSeen = 0, env = process.env) {
  const verb = kind === 'warn' ? 'flagged' : 'stopped';
  const cap = freeCap();
  const have = Number.isInteger(count) && count > cap
    ? `You have ${count} useful checks; Free keeps ${cap} active. Pro keeps all ${count} active`
    : `That check is free and stays on. Pro ($${proPrice()}/mo) keeps every learned check active (Free keeps ${cap}) and adds recall of every lesson`;
  // Proof of value first: an install that has been protected more than once hears the count, not just the cap.
  const lead = blocksSeen >= PROOF_BLOCKS
    ? `ThumbGate has now stopped ${blocksSeen} risky tool calls on this machine, latest ${stoppedPhrase(gateId)}.`
    : `ThumbGate just ${verb} ${stoppedPhrase(gateId)}.`;
  return `${lead} ${have} - ${upsellUrl(gateId, env)} | ${teamSentence()}`;
}

// A paying, licensed, creator or owner install never sees the line. The 7-day trial is NOT exempt:
// the first block almost always lands inside it, and that is exactly when this line should show.
function isVerifiedOnlyKey(value) {
  try {
    return require('./license').isVerifiedOnlyKey(value);
  } catch {
    const v = String(value || '').trim();
    return v.startsWith('tg_s_') || v.split('.').length === 3;
  }
}

function defaultExempt(env, count = learnedRuleCount()) {
  if (env.THUMBGATE_API_KEY && !isVerifiedOnlyKey(env.THUMBGATE_API_KEY)) return 'paid';
  if (env.THUMBGATE_NO_RATE_LIMIT === '1') return 'paid';
  try { if (require('./pro-local-dashboard').isCreatorDev()) return 'creator'; } catch { /* unavailable */ }
  try { if (require('./license').isProLicensed()) return 'paid'; } catch { /* unavailable */ }
  try { if (require('./cli-telemetry').classifyInstall() === 'owner') return 'owner'; } catch { /* unavailable */ }
  if (count <= freeCap()) return 'under-cap';
  return null;
}

function resolveStateDir(env, stateDir) {
  if (stateDir) return stateDir;
  if (env.THUMBGATE_STATE_DIR) return env.THUMBGATE_STATE_DIR;
  try { return path.dirname(require('./cli-telemetry').INSTALL_ID_PATH); } catch { return null; }
}

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : { corrupt: true };
  } catch (err) {
    return err && (err.code === 'ENOENT' || err.code === 'ENOTDIR') ? null : { corrupt: true };
  }
}

/**
 * Decide whether to show the line for a real block, and record it when shown.
 * @returns {{ show: boolean, line?: string, reason?: string }}
 */
// Ping when the line is shown. Never in tests unless a tracker is injected. The hook process exits
// right after printing, so a plain fire-and-forget ping never left the machine (upsellShown stayed 0
// on production while the line was showing); a detached child delivers it instead.
function defaultTrack(eventType, metadata, env) {
  if (env.NODE_TEST_CONTEXT || env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT) return;
  if (require('./cli-telemetry').telemetryOff(env)) return;
  try { require('./cli-telemetry').trackEventDetached(eventType, metadata); } catch { /* best-effort */ }
}

function shown(gate, shownCount, track, env, kind, blocksSeen = 0) {
  const meta = { gateId: gate ? String(gate).slice(0, 120) : null, shownCount, kind };
  if (blocksSeen >= PROOF_BLOCKS) { meta.path = 'proof_of_value'; meta.blocksSeen = blocksSeen; }
  else if (blocksSeen >= FIRST_SHOW_BLOCKS) { meta.path = 'first_real_block'; meta.blocksSeen = blocksSeen; }
  const channel = upsellChannel(env);
  if (channel) meta.channel = channel;
  meta.offers = 'pro,team';
  try { track('first_block_upsell_shown', meta, env); } catch { /* best-effort */ }
  return { show: true, line: buildLine(gate, kind, learnedRuleCount(), blocksSeen, env) };
}

// A line that was due but could not be shown because of the machine, not the person (the state folder cannot be
// written or read, or a parallel hook held the lock). Each one sends `first_block_upsell_skipped` with the reason,
// so the activated -> shown funnel can tell "never shown" from "shown but not counted". Routine silences (cooldown,
// opt-out, CI, paid, owner) send nothing. Dec 12, 2026: 10 activated installs, 0 recorded showings; a real Claude
// Code run showed and recorded the line, while an unwritable ~/.thumbgate showed nothing and recorded nothing.
const SKIP_REASONS_REPORTED = new Set(['state-unwritable', 'no-state-dir', 'state-corrupt', 'locked', 'error', 'no-gate-id', 'full-check-unavailable']);

// The same switches that keep the line away also keep its skip ping away (opt-out, CI, sandbox evaluation).
function maybeUpsellSilenced(env) {
  return env.THUMBGATE_NO_UPSELL === '1' || CI_VARS.some((name) => env[name]) || env.THUMBGATE_SANDBOX_EVAL === '1';
}

// A deny that bypasses maybeUpsell (no gate id, floor deny) counts as a skip only when the line was due: not
// silenced, not paid/creator/owner, and not inside the 7-day cooldown of the last showing.
function skipWasDue(env, options = {}) {
  if (maybeUpsellSilenced(env)) return false;
  try {
    const reason = (options.exempt || defaultExempt)(env);
    if (reason && reason !== 'under-cap') return false;
  } catch { /* unknown: treat as due */ }
  try {
    const dir = resolveStateDir(env, options.stateDir);
    const state = dir ? readState(path.join(dir, STATE_FILE)) : null;
    const last = state && !state.corrupt ? Number(state.lastShownAt) : NaN;
    if (Number.isFinite(last) && (options.now || Date.now()) - last < COOLDOWN_MS) return false;
  } catch { /* unreadable: treat as due */ }
  return true;
}

function maybeUpsell(options = {}) {
  const result = decideUpsell(options);
  try {
    if (result && !result.show && SKIP_REASONS_REPORTED.has(result.reason)) {
      const env = options.env || process.env;
      const track = options.track || defaultTrack;
      const meta = { gateId: options.gate ? String(options.gate).slice(0, 120) : null, kind: options.kind || 'deny', reason: result.reason };
      const channel = upsellChannel(env);
      if (channel) meta.channel = channel;
      track('first_block_upsell_skipped', meta, env);
    }
  } catch { /* best-effort */ }
  return result;
}

function decideUpsell({ gate, kind = 'deny', env = process.env, now = Date.now(), stateDir, exempt = defaultExempt, track = defaultTrack } = {}) {
  try {
    if (env.THUMBGATE_NO_UPSELL === '1') return { show: false, reason: 'opt-out' };
    if (CI_VARS.some((name) => env[name])) return { show: false, reason: 'ci' };
    if (env.THUMBGATE_SANDBOX_EVAL === '1') return { show: false, reason: 'sandbox' };
    const exemptReason = exempt(env);
    const proofPath = exemptReason === 'under-cap';
    if (exemptReason && !proofPath) return { show: false, reason: exemptReason };

    const dir = resolveStateDir(env, stateDir);
    if (!dir) return { show: false, reason: 'no-state-dir' };
    const file = path.join(dir, STATE_FILE);
    const record = { firstShownAt: new Date(now).toISOString(), lastShownAt: now, shownCount: 1 };
    const state = readState(file);

    if (proofPath) return proofOfValue({ gate, kind, env, now, dir, file, track });

    if (state === null) {
      // First ever: claim with an exclusive create so two parallel hooks cannot both show it.
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(record), { flag: 'wx' });
      } catch (err) {
        return { show: false, reason: err && err.code === 'EEXIST' ? 'claimed-elsewhere' : 'state-unwritable' };
      }
      return shown(gate, 1, track, env, kind);
    }

    if (state.corrupt) {
      // Unreadable state: stay quiet now and restart the 7-day clock so it heals.
      try { fs.writeFileSync(file, JSON.stringify({ ...record, firstShownAt: null, shownCount: 0 })); } catch { /* ignore */ }
      return { show: false, reason: 'state-corrupt' };
    }

    const last = Number(state.lastShownAt);
    if (Number.isFinite(last) && now - last < COOLDOWN_MS) return { show: false, reason: 'cooldown' };

    const next = {
      firstShownAt: state.firstShownAt || record.firstShownAt,
      lastShownAt: now,
      shownCount: (Number(state.shownCount) || 0) + 1,
      blocksSeen: Number(state.blocksSeen) || 0,
    };
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next));
      fs.renameSync(tmp, file);
    } catch {
      return { show: false, reason: 'state-unwritable' };
    }
    return shown(gate, next.shownCount, track, env, kind);
  } catch {
    return { show: false, reason: 'error' };
  }
}

// Under the learned-rule cap, count every real stop in the same state file and speak on the first one (then at
// most every 7 days), leading with the count once ThumbGate has stopped PROOF_BLOCKS calls.
function proofOfValue({ gate, kind, env, now, dir, file, track }) {
  // Parallel hooks must not both read the same count, so the read-modify-write runs under an exclusive lock
  // file; a hook that cannot take it stays quiet (its stop is simply not counted).
  const lock = `${file}.lock`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    try { if (now - fs.statSync(lock).mtimeMs > 5000) fs.unlinkSync(lock); } catch { /* no lock yet */ }
    fs.closeSync(fs.openSync(lock, 'wx'));
  } catch { return { show: false, reason: 'locked' }; }
  try {
    const state = readState(file);
    if (state && state.corrupt) return { show: false, reason: 'state-corrupt' };
    // A warning is a real first moment too (hard denies became rare after the Dec 1 cut), but it was not a
    // stop, so it never adds to the "stopped N" count and never leads with it.
    const isWarn = kind === 'warn';
    const blocksSeen = (state && Number(state.blocksSeen) || 0) + (isWarn ? 0 : 1);
    const last = state ? Number(state.lastShownAt) : NaN;
    const due = (isWarn || blocksSeen >= FIRST_SHOW_BLOCKS) && !(Number.isFinite(last) && now - last < COOLDOWN_MS);
    const next = {
      firstShownAt: (state && state.firstShownAt) || (due ? new Date(now).toISOString() : null),
      lastShownAt: due ? now : (state ? state.lastShownAt : null),
      shownCount: (state && Number(state.shownCount) || 0) + (due ? 1 : 0),
      blocksSeen,
    };
    try {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next));
      fs.renameSync(tmp, file);
    } catch { return { show: false, reason: 'state-unwritable' }; }
    if (!due) return { show: false, reason: 'under-cap' };
    return shown(gate, next.shownCount, track, env, kind, isWarn ? 0 : blocksSeen);
  } finally {
    try { fs.unlinkSync(lock); } catch { /* already gone */ }
  }
}

function gateIdFromReason(reason) {
  const match = /^\[GATE:([^\]]+)\]/.exec(String(reason || ''));
  return match ? match[1] : null;
}

/**
 * Add `systemMessage` to a hook response object when it is a real deny or a gate warning and the line is due.
 * Returns the same object (mutated) or an untouched one; never throws.
 * `gateOverride` names a block that carries no [GATE:id] prefix (a learned-lesson block).
 */
function attachUpsell(response, options = {}) {
  try {
    if (!response || typeof response !== 'object' || response.systemMessage) return response;
    const hook = response.hookSpecificOutput || {};
    const isDeny = hook.permissionDecision === 'deny';
    const warning = !hook.permissionDecision && /^\[GATE:[^\]]+\] WARNING:/.test(String(hook.additionalContext || ''));
    if (!isDeny && !warning) return response;
    const reason = String(isDeny ? (hook.permissionDecisionReason || response.reason || '') : hook.additionalContext);
    if (/APPROVAL REQUIRED/.test(reason)) return response;
    const gate = options.gateOverride || gateIdFromReason(reason);
    if (!gate && isDeny) {
      // A deny with no [GATE:id] prefix never carries the line; record that it was skipped so the funnel can see it.
      try {
        const env = options.env || process.env;
        if (skipWasDue(env, options)) (options.track || defaultTrack)('first_block_upsell_skipped', { gateId: null, kind: 'deny', reason: 'no-gate-id' }, env);
      } catch { /* best-effort */ }
      return response;
    }
    if (!gate || gate === 'financial-control') return response;
    const result = maybeUpsell({ ...options, gate, kind: isDeny ? 'deny' : 'warn' });
    if (result.show) response.systemMessage = result.line;
    // The offer rests for 7 days; a rule the person taught still says it fired, with no offer attached.
    else if (!['ci', 'sandbox'].includes(result.reason) && taughtByPerson(gate)) response.systemMessage = `ThumbGate just ${isDeny ? 'stopped' : 'flagged'} ${TAUGHT_PHRASE}.`;
    return response;
  } catch {
    return response;
  }
}

/**
 * The hook's full check failed or ran out of time and the hard-block floor answered instead (gate-check-core
 * timeoutVerdict). That deny never passes through attachUpsell, so the line cannot show. Record the skip.
 * Dec 12, 2026: with ~/.thumbgate not writable by the hook's user, the full check throws EACCES on gate-stats.json,
 * the floor denies, first_block is still reported, and the offer is never shown or counted.
 */
function noteFloorDeny(output, options = {}) {
  try {
    const env = options.env || process.env;
    if (!skipWasDue(env, options)) return false;
    const parsed = typeof output === 'string' ? JSON.parse(output) : output;
    const hook = (parsed && parsed.hookSpecificOutput) || {};
    if (hook.permissionDecision !== 'deny' && parsed.decision !== 'block') return false;
    const meta = { gateId: null, kind: 'deny', reason: 'full-check-unavailable' };
    const channel = upsellChannel(env);
    if (channel) meta.channel = channel;
    (options.track || defaultTrack)('first_block_upsell_skipped', meta, env);
    return true;
  } catch {
    return false;
  }
}

/** String form for the gate engine's hook output. */
function withFirstBlockUpsell(output, options = {}) {
  try {
    if (typeof output !== 'string') return output;
    let parsed;
    try { parsed = JSON.parse(output); } catch { return output; }
    const before = parsed && parsed.systemMessage;
    const after = attachUpsell(parsed, options);
    return after && after.systemMessage && after.systemMessage !== before ? JSON.stringify(after) : output;
  } catch {
    return output;
  }
}

// ---------------------------------------------------------------------------
/**
 * Pro value ask (separate from the upsell line above; this part writes to the terminal).
 *
 * One question, asked once per install: "What would make ThumbGate Pro worth $19/mo to you?"
 *
 * Why: last week 30 installs reached their first gated tool call, but CLI telemetry is anonymous
 * (a random install id), so nobody can email them. The CLI is the only channel that reaches them.
 *
 * Where it runs:
 *   - right after `thumbgate init` in an interactive terminal (asked once, Enter skips), and
 *   - on demand with `thumbgate pro-ask` (always asks, still one answer per run).
 *
 * Never asked: in CI, without a TTY on both stdin and stdout, with THUMBGATE_NO_PRO_ASK=1,
 * after an explicit no (THUMBGATE_NO_TELEMETRY=1, DO_NOT_TRACK=1 or `thumbgate telemetry off`; the answer
 * travels as a ping). Usage pings being off by default does NOT stop it: the answer is the person's own typed message, to a Pro install, or once the one-time state file exists (or can't be written).
 *
 * The answer is sent as a `pro_value_answer` ping with the anonymous install id and the text in
 * `reasonDetail` (the server keeps 160 characters). Nothing else about the machine or repo is added.
 */

const PRO_ASK_QUESTION = 'What would make ThumbGate Pro worth $19/mo to you?';
const PRO_ASK_OFFER = 'Early answers get 3 months of Pro free: add an email to your answer if you want it.';
const PRO_ASK_STATE_FILE = 'pro-value-ask.json';
const PRO_ASK_MAX_ANSWER = 160;
const PROMPT_TIMEOUT_MS = 90 * 1000;

function proAskStatePath(env, stateDir) {
  const dir = resolveStateDir(env, stateDir);
  return dir ? path.join(dir, PRO_ASK_STATE_FILE) : null;
}

function proAskAlreadyAsked(env, stateDir) {
  try { const file = proAskStatePath(env, stateDir); return !file || fs.existsSync(file); } catch { return true; }
}

function markProAsked(outcome, env, stateDir, now = new Date()) {
  try {
    const file = proAskStatePath(env, stateDir);
    if (!file) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ askedAt: now.toISOString(), outcome })}\n`);
    return true;
  } catch {
    return false;
  }
}

function defaultProTier() {
  try { return Boolean(require('./rate-limiter').isProTier()); } catch { return false; }
}

/**
 * Returns null when the question may be asked, otherwise the reason it is skipped.
 * `force` (the `pro-ask` command) ignores only the once-per-install state.
 */
function proAskSkipReason({ env = process.env, stdin = process.stdin, stdout = process.stdout, stateDir, isPro = defaultProTier, force = false } = {}) {
  if (env.THUMBGATE_NO_PRO_ASK === '1') return 'opted_out';
  // Only an explicit no stops the question: usage pings being off by default must not kill the Pro ask.
  if (require('./cli-telemetry').telemetryRefused(env)) return 'telemetry_off';
  if ([...CI_VARS, 'BUILDKITE'].some((name) => env[name])) return 'ci';
  if (!stdin || !stdin.isTTY || !stdout || !stdout.isTTY) return 'not_tty';
  if (isPro()) return 'pro';
  if (!force && proAskAlreadyAsked(env, stateDir)) return 'already_asked';
  return null;
}

function cleanProAnswer(answer) {
  return String(answer || '').replace(/\s+/g, ' ').trim().slice(0, PRO_ASK_MAX_ANSWER);
}

function promptProAnswer({ stdin, stdout, timeoutMs = PROMPT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rl.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(''), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    rl.on('close', () => finish(''));
    rl.question('  > ', (answer) => finish(answer));
  });
}

/**
 * Ask once and send the answer. Resolves to { asked, outcome, sent }.
 * Injectables (prompt, send) keep tests off the network and off a real terminal.
 */
async function maybeAskProValue({
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stateDir,
  isPro = defaultProTier,
  force = false,
  source = 'init',
  prompt = promptProAnswer,
  send,
} = {}) {
  const reason = proAskSkipReason({ env, stdin, stdout, stateDir, isPro, force });
  if (reason) return { asked: false, outcome: reason, sent: false };
  // Record the ask before prompting, so a Ctrl-C or a failed send never asks twice.
  if (!markProAsked('asked', env, stateDir) && !force) return { asked: false, outcome: 'state_unwritable', sent: false };

  stdout.write(`\n  One question from the person who built ThumbGate (Enter skips, never asked again):\n  ${PRO_ASK_QUESTION}\n  ${PRO_ASK_OFFER}\n  (Your answer is sent once, anonymously, only because you typed it. Usage pings stay as you set them.)\n`);
  const answer = cleanProAnswer(await prompt({ stdin, stdout }));
  if (!answer) {
    markProAsked('skipped', env, stateDir);
    stdout.write('  Skipped. Answer any time with: npx thumbgate pro-ask\n\n');
    return { asked: true, outcome: 'skipped', sent: false };
  }

  const deliver = send || ((metadata) => require('./cli-telemetry').trackEvent('pro_value_answer', metadata, { awaitDelivery: true, userInitiated: true }));
  let sent = false;
  try { sent = Boolean(await deliver({ reasonDetail: answer, source, utmMedium: 'cli', utmCampaign: 'pro_value_ask' })); } catch { sent = false; }
  markProAsked(sent ? 'answered' : 'answer_not_sent', env, stateDir);
  stdout.write(sent
    ? '  Thank you. Igor reads every answer himself.\n\n'
    : '  Could not send that (offline?). Email it to support@thumbgate.ai instead, thank you.\n\n');
  return { asked: true, outcome: sent ? 'answered' : 'answer_not_sent', sent };
}

/**
 * When security-baseline turns an allow into a new deny, record first_block activation
 * (sharing the install's ~/.thumbgate/install-id with cli_init) and attach the Pro/Team upsell line.
 */
function applyBaselineActivationAndUpsell(previous, next, env = process.env, upsellOptions = {}) {
  try {
    const hso = JSON.parse(next)?.hookSpecificOutput;
    if (hso?.permissionDecision !== 'deny') return next;
    if (previous && JSON.parse(previous)?.hookSpecificOutput?.permissionDecision === 'deny') return next;
    const gateId = String(hso.permissionDecisionReason || '').match(/^\[GATE:([\w:.-]{1,128})\]/)?.[1] || null;
    if (env?.THUMBGATE_SANDBOX_EVAL !== '1') {
      try { require('./activation-tracker').reportFirstBlockActivation({ gateId, env }); } catch { /* best-effort */ }
    }
    return withFirstBlockUpsell(next, { env, ...(upsellOptions || {}) });
  } catch {
    return next;
  }
}

module.exports = {
  COOLDOWN_MS,
  FIRST_SHOW_BLOCKS,
  PROOF_BLOCKS,
  PLUGIN_CHANNEL,
  upsellChannel,
  PRICING_URL,
  TEAM_URL,
  STATE_FILE,
  upsellUrl,
  STOPPED_PHRASES,
  stoppedPhrase,
  TAUGHT_PHRASE,
  taughtByPerson,
  buildLine,
  maybeUpsell,
  SKIP_REASONS_REPORTED,
  defaultExempt,
  learnedRuleCount,
  attachUpsell,
  withFirstBlockUpsell,
  applyBaselineActivationAndUpsell,
  noteFloorDeny,
  gateIdFromReason,
  PRO_ASK_QUESTION,
  PRO_ASK_OFFER,
  PRO_ASK_STATE_FILE,
  PRO_ASK_MAX_ANSWER,
  proAskSkipReason,
  cleanProAnswer,
  maybeAskProValue,
};
