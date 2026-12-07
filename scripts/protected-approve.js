'use strict';

/**
 * protected-approve.js: the person's own, time-boxed approval to edit one protected file (a hook script, a gate
 * config, the agent's settings). Three human paths reach it, and none is an agent button or tool:
 *
 *   chat       type `approve <file> — <why>`            (scripts/person-approval.js, prompt hook)
 *   terminal   `npx thumbgate approve <file> --reason`  (this file: needs a real terminal and a typed word)
 *   dashboard  `npx thumbgate dashboard --open`          (src/api/server.js POST /v1/unblock/approve-path,
 *                                                         loopback only, typed confirmation word)
 *
 * Every grant is one hour, covers only the named paths, and writes an audit receipt (who, what, why, how).
 * Known gap, not changed here: the older approve_protected_action MCP tool and POST /v1/gates/protected-approval still
 * write the same grant for any caller that can reach them. Retiring or person-gating them is a separate product decision.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { validTargets, PERSON_APPROVAL_TTL_MS } = require('./person-approval');

const CONFIRM_WORD = 'approve';
const MIN_REASON = 12;

/** Gates whose block lifts for one named file once the person approves it (matchSelfProtectHardFloor honours the approval). */
const PATH_APPROVABLE_GATES = Object.freeze(['self-protect-config', 'self-protect-hooks-disable']);

function isPathApprovable(gateId) {
  return PATH_APPROVABLE_GATES.includes(String(gateId || ''));
}

/** The line a refusal shows so the person can approve the one file. */
function approvalLine(file) {
  const target = file ? String(file) : '<file>';
  return `\nOnly you can approve this edit (1 hour, ${file ? 'this file' : 'that file'} only): `
    + `type  approve ${target} — <why>  in chat, or run  npx thumbgate approve ${target} --reason "<why>"  in a terminal, `
    + 'or open  npx thumbgate dashboard --open  and use Approve a protected file.';
}

/**
 * Record the approval and its audit receipt. `via` is who vouches for the person: 'terminal' (a TTY plus the typed
 * word) or 'dashboard' (a loopback click plus the typed word). Callers must have done that check; this does not.
 */
function approvePaths({ paths, reason, via, by, feedbackDir, ttlMs = PERSON_APPROVAL_TTL_MS } = {}) {
  const globs = (Array.isArray(paths) ? paths : [paths]).map((p) => String(p || '').trim()).filter(Boolean);
  if (!validTargets(globs)) {
    return { ok: false, error: 'Name 1 to 8 specific files or folders (no "*", no "..", no spaces-only text).' };
  }
  // One named file per approval from the terminal or dashboard: a glob would widen it past what the deny line promises.
  if (globs.some((g) => /[*?[\]{}]/.test(g))) return { ok: false, error: 'Name the exact file: wildcards are not accepted here.' };
  const why = String(reason || '').trim();
  if (why.length < MIN_REASON) return { ok: false, error: `Write why in one sentence (${MIN_REASON}+ characters).` };

  const entry = grantAcrossSessions({
    pathGlobs: globs,
    reason: `Approved by the person via ${via}: ${why}`.slice(0, 400),
    evidence: `person-${via}: ${globs.join(', ')}`.slice(0, 400),
    ttlMs,
  });
  let receipt = null;
  try {
    receipt = require('./override-audit').recordOverride({
      gateId: 'protected-path-approval',
      source: via === 'dashboard' ? 'api' : 'cli',
      actor: by || process.env.USER || 'owner',
      reason: why,
      evidence: `via ${via}; paths ${globs.join(', ')}`,
      ttlMs,
      pathGlobs: globs,
      feedbackDir,
    });
  } catch { /* the grant stands; the receipt is best effort */ }
  return { ok: true, entry, receipt: Boolean(receipt), paths: globs, expiresAt: new Date(entry.expiresAt).toISOString() };
}

function parseArgs(argv) {
  const out = { paths: [], reason: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--reason' || a === '--why') { out.reason = String(argv[i + 1] || ''); i += 1; } else if (a.startsWith('--reason=')) out.reason = a.slice(9);
    else if (a === '--json') out.json = true;
    else if (!a.startsWith('--')) out.paths.push(a);
  }
  return out;
}

function ask(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output });
    rl.question(question, (answer) => { rl.close(); resolve(String(answer || '').trim()); });
  });
}

/**
 * `thumbgate approve <file...> --reason "why"`. Needs an interactive terminal on both ends and the typed word, so an
 * agent's non-interactive shell cannot run it (same rule as `thumbgate forget --apply`).
 */
async function runCli(argv = [], { io = {}, log = console.log, error = console.error } = {}) {
  const args = parseArgs(argv);
  if (!args.paths.length) {
    error('Usage: npx thumbgate approve <file> [<file>...] --reason "why"\nApproves edits to those protected files for 1 hour, from a terminal only.');
    return 1;
  }
  if (!validTargets(args.paths)) { error('Name 1 to 8 specific files or folders (no "*", no "..").'); return 1; }
  if (args.reason.trim().length < MIN_REASON) { error(`Add --reason "<why>" (${MIN_REASON}+ characters).`); return 1; }
  const input = io.input || process.stdin;
  const output = io.output || process.stdout;
  if (!input.isTTY || !output.isTTY) {
    error('Approval needs a person at a terminal: this shell is not interactive, so it was not granted.\n'
      + `Run the same command yourself in a terminal, or type  approve ${args.paths.join(', ')} — <why>  in chat, or use the dashboard.`);
    return 2;
  }
  log(`Approve edits to ${args.paths.join(', ')} for 1 hour.\nReason: ${args.reason.trim()}`);
  const typed = await ask(`Type "${CONFIRM_WORD}" to confirm: `, { input, output });
  if (typed.toLowerCase() !== CONFIRM_WORD) { error('Not confirmed. Nothing was approved.'); return 1; }
  const result = approvePaths({ paths: args.paths, reason: args.reason, via: 'terminal', by: process.env.USER });
  if (!result.ok) { error(result.error); return 1; }
  log(`Approved ${result.paths.join(', ')} until ${result.expiresAt}. Recorded in the audit log. Tell the agent to retry.`);
  return 0;
}

// The files a self-protect refusal named, so a bare "approve" typed by the person right after it means those files.
// One record per agent session (the hook's session id), so another session's refusal is never approved by mistake.
// The file names start with governance-state, so the self-protect floor keeps agents from writing them.
const DENIAL_WINDOW_MS = 10 * 60 * 1000;
const DENIAL_PREFIX = 'governance-state.last-denial.';
const envSession = () => process.env.THUMBGATE_SESSION_AGENT || process.env.THUMBGATE_SESSION_ID || process.env.CLAUDE_SESSION_ID || null;

function stateDir() {
  return path.dirname(require('./gates-engine').GOVERNANCE_STATE_PATH);
}

function denialPath(sessionId) {
  const key = String(sessionId || envSession() || '').trim() || 'default';
  return path.join(stateDir(), `${DENIAL_PREFIX}${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}.json`);
}

function recordDenial(gate, files, { sessionId, now = Date.now() } = {}) {
  try {
    const list = (files || []).map(String).filter((f) => f && !/[*?[\]{}\s]/.test(f) && validTargets([f])).slice(0, 8);
    if (!isPathApprovable(gate) || !list.length) return;
    fs.mkdirSync(stateDir(), { recursive: true });
    // approvalSession: the session whose governance file the gate reads, so a grant made elsewhere lands there.
    fs.writeFileSync(denialPath(sessionId), JSON.stringify({ gate, files: list, at: now, approvalSession: envSession() }));
  } catch { /* a missing hint never blocks a refusal */ }
}

function readLastDenial({ sessionId, now = Date.now() } = {}) {
  try {
    const d = JSON.parse(fs.readFileSync(denialPath(sessionId), 'utf8'));
    return d && Number(d.at) > now - DENIAL_WINDOW_MS ? d : null;
  } catch { return null; }
}

function consumeLastDenial({ sessionId } = {}) {
  try { fs.unlinkSync(denialPath(sessionId)); } catch { /* already gone */ }
}

function listRecentDenials(now = Date.now()) {
  try {
    return fs.readdirSync(stateDir()).filter((f) => f.startsWith(DENIAL_PREFIX))
      .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(stateDir(), f), 'utf8')); } catch { return null; } })
      .filter((d) => d && Number(d.at) > now - DENIAL_WINDOW_MS && Array.isArray(d.files));
  } catch { return []; }
}

/**
 * Write the grant where the refused agents will read it: this process's governance file, plus the file of every
 * session refused on one of these paths in the last 10 minutes (a terminal or the dashboard runs without the agent's
 * session environment, so a plain write would never reach it).
 */
function grantAcrossSessions(input) {
  const engine = require('./gates-engine');
  const sessions = new Set([input.sessionId || null]);
  for (const d of listRecentDenials()) {
    if (d.files.some((f) => (input.pathGlobs || []).includes(f))) sessions.add(d.approvalSession || null);
  }
  let entry = null;
  for (const sid of sessions) entry = engine.approveProtectedAction({ ...input, sessionId: sid || undefined });
  return entry;
}

/** Active protected-path approvals, for the dashboard list. */
function listActive(now = Date.now()) {
  try {
    const state = require('./gates-engine').loadGovernanceState();
    return (state.protectedApprovals || [])
      .filter((e) => e && Number(e.expiresAt) > now)
      .map((e) => ({ id: e.id, pathGlobs: e.pathGlobs, reason: e.reason, expiresAt: new Date(e.expiresAt).toISOString() }));
  } catch { return []; }
}

module.exports = {
  CONFIRM_WORD, PATH_APPROVABLE_GATES, isPathApprovable, approvalLine, approvePaths, grantAcrossSessions, runCli, listActive, recordDenial, readLastDenial, consumeLastDenial,
};
