'use strict';

/**
 * Cursor `beforeShellExecution` hook adapter.
 *
 * Cursor sends `{"command":"..."}` on stdin and reads `{"permission":"allow"|"deny"}`.
 * ThumbGate `gate-check` speaks Claude Code PreToolUse JSON (`hookSpecificOutput.permissionDecision`).
 * This script maps between the two contracts without enabling THUMBGATE_STRICT_ENFORCEMENT.
 * If the gate itself errors (bad input, engine failure) it answers deny: it fails closed.
 */

const fs = require('fs');
const path = require('path');

const PKG_ROOT = path.resolve(__dirname, '..');

// Cursor runs plugin hooks from the plugin's install directory, so process.cwd() is not the project. The project is
// workspace_roots[0]; without it a thumbs-down and the next gate check read different feedback directories.
function cursorProjectDir(payload = {}) {
  if (payload.cwd) return payload.cwd;
  if (Array.isArray(payload.workspace_roots) && payload.workspace_roots[0]) return String(payload.workspace_roots[0]);
  return process.cwd();
}

function cursorPayloadToPreToolUse(payload = {}) {
  const command = payload.command
    ?? payload.tool_input?.command
    ?? payload.toolInput?.command
    ?? '';
  return {
    tool_name: 'Bash',
    tool_input: { command: String(command) },
    cwd: cursorProjectDir(payload),
    ...(Array.isArray(payload.workspace_roots) && { workspace_roots: payload.workspace_roots }),
    thumbgate_host: 'cursor',
    // Cursor's conversation id lets a later thumbs-down find the command it is about.
    ...(payload.conversation_id || payload.session_id ? { session_id: String(payload.conversation_id || payload.session_id) } : {}),
  };
}

// The security baseline (scripts/security-baseline.js) runs on Cursor calls too, the same as on Claude Code's gate-check
// (#6343): before this, Cursor shell and MCP calls skipped it, so a baseline ask (gh auth token) became a plain allow.
function withSecurityBaseline(verdictText, input, env) {
  let out = verdictText;
  try { out = require(path.join(PKG_ROOT, 'scripts', 'security-baseline')).applyBaseline(out, input, { env: env || process.env, host: 'cursor' }); } catch { /* keep the engine verdict */ }
  // Strict mode: high-risk warnings ask, the same rule as Claude Code's gate-check (scripts/gate-check-core.js).
  try { out = require(path.join(PKG_ROOT, 'scripts', 'gate-check-core')).strictWarningsAsk(out, env || process.env); } catch { /* keep */ }
  return out;
}

/**
 * Claude Code PreToolUse JSON -> Cursor hook answer. deny -> deny; ask -> ask (Cursor shows its own approval prompt in
 * beforeShellExecution and beforeMCPExecution); a warning stays an allow with the warning attached (in strict mode a
 * high-risk warning has already become an ask, see withSecurityBaseline).
 */
function preToolUseVerdictToCursor(verdictText, options = {}) {
  let parsed = {};
  try {
    parsed = JSON.parse(verdictText || '{}');
  } catch {
    parsed = {};
  }
  const hso = parsed.hookSpecificOutput || {};
  const decision = hso.permissionDecision || parsed.decision || 'allow';
  if (decision === 'deny' || decision === 'block') {
    const reason = String(
      hso.permissionDecisionReason || parsed.reason || 'Blocked by ThumbGate prevention rule.',
    ).trim();
    // systemMessage is for the person only (an approve-once code): Cursor's user_message, never agent_message.
    const personOnly = String(parsed.systemMessage || '').trim();
    return {
      permission: 'deny',
      user_message: personOnly ? `${reason}\n\n${personOnly}` : reason,
      agent_message: reason,
    };
  }
  if (decision === 'ask') {
    const reason = String(hso.permissionDecisionReason || parsed.reason || 'ThumbGate asks a person to approve this call.').trim();
    return { permission: 'ask', user_message: reason, agent_message: reason };
  }
  const out = { permission: 'allow' };
  const advisory = String(hso.additionalContext || hso.systemReminder || '').trim();
  const warned = advisory && (decision === 'warn' || /\[GATE:|WARNING|ThumbGate warning/i.test(advisory));
  if (warned) {
    out.user_message = advisory;
    out.agent_message = advisory;
  }
  return out;
}

// beforeShellExecution shows user_message to the person; preToolUse does not (Cursor 3.23, forum report
// "preToolUse hides user_message"). So only beforeShellExecution may carry an approve-once code.
async function runCursorShellGate(stdinText, options = {}) {
  const payload = stdinText.trim() ? JSON.parse(stdinText) : {};
  const { runAsync } = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
  const input = cursorPayloadToPreToolUse(payload);
  // Set here, in-process: stdin JSON cannot carry a Symbol. The same Symbol.for key as secret-approve-once.js, so a
  // broken approve-once module cannot break every Cursor shell call.
  if (!options.fromPreToolUse) input[Symbol.for('thumbgate.cursorShellPersonChannel')] = true;
  const env = options.env || process.env;
  const verdict = withSecurityBaseline(await runAsync(input, require('./gate-check-core').hookRunOptions(env)), input, env);
  return preToolUseVerdictToCursor(verdict, { env });
}

// ---- Time budget (docs/designs/2026-12-03-cursor-gate-budget.md) ----------------------------------------------
// Cursor kills a hook after 10 s and, with failClosed: true, blocks the command. The full check runs in a child
// process so even a synchronous hang (a native module load) cannot outlast the budget. When the check cannot finish
// (timeout, or a native module that does not load), the blocking floor decides in a second child: everything that
// blocks by default still denies, and anything else is allowed with a warning. If the floor cannot answer either,
// or strict mode is on, the command is denied. Any other error still denies.

// 2500 ms (was 6000; field report, 4 Dec 2026: commits and pushes waited on the full check).
const DEFAULT_BUDGET_MS = 2500;
const MAX_BUDGET_MS = 6500;
const FLOOR_DEADLINE_MS = 2000;
const TOTAL_DEADLINE_MS = 9000; // from process start (Node start included), leaving 1 s of Cursor's 10 s for printing.
const FALLBACK = Symbol.for('thumbgate.cursorGateFallback'); // not serialized; tells the caller to skip self-heal

// Git reads these as config, so a project's core.fsmonitor or untracked cache cannot stall the floor's git calls.
const FLOOR_GIT_ENV = {
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'core.fsmonitor',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'core.untrackedCache',
  GIT_CONFIG_VALUE_1: 'false',
  GIT_OPTIONAL_LOCKS: '0',
};

/**
 * True only for a runtime that is missing a piece: a native addon that does not load, a missing third-party package,
 * or bindings that were never built. Judged on error codes and the start of the bindings message, never on text
 * that could quote the command, and never for ThumbGate's own files (a half-swapped runtime fails closed).
 */
function isMissingInfrastructureError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === 'ERR_DLOPEN_FAILED') return true;
  if (err.code === 'MODULE_NOT_FOUND') {
    const m = /^Cannot find module '([^']+)'/.exec(String(err.message || ''));
    const name = m ? m[1] : '';
    return Boolean(name) && !/^[./\\]/.test(name) && !/^[A-Za-z]:[\\/]/.test(name) && !name.includes(PKG_ROOT);
  }
  return !err.code && String(err.message || '').startsWith('Could not locate the bindings file');
}

function budgetMs(env = process.env) {
  const n = Number(env.THUMBGATE_CURSOR_GATE_BUDGET_MS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BUDGET_MS;
  return Math.min(MAX_BUDGET_MS, Math.max(500, Math.round(n)));
}

// Same rule as gates-engine resolveGovernanceMode() === 'live'.
function isStrict(env = process.env) {
  return env.THUMBGATE_STRICT_ENFORCEMENT === '1' || String(env.THUMBGATE_GOVERNANCE_MODE || '').trim().toLowerCase() === 'live';
}

function denyVerdict(reason) {
  return { permission: 'deny', user_message: reason, agent_message: reason };
}

function auditFallback(toolInput, decision, gateId, message, hook) {
  try {
    require(path.join(PKG_ROOT, 'scripts', 'audit-trail')).recordAuditEvent({
      toolName: 'Bash', toolInput, decision, gateId, message, severity: decision === 'deny' ? 'high' : 'medium',
      source: 'cursor-shell-gate', hook,
    });
  } catch { /* auditing never changes the decision */ }
}

/** In-process blocking floor (run by the --floor child): a Cursor deny, or null. Throws when the engine cannot load. */
function blockingFloorVerdict(stdinText, why, hook) {
  const payload = stdinText.trim() ? JSON.parse(stdinText) : {};
  const input = cursorPayloadToPreToolUse(payload);
  const { evaluateBlockingFloor, rememberAllowedShellCommand } = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
  const hit = evaluateBlockingFloor(input);
  // Every fallback is audited, so the fallback rate is visible (gate id cursor-gate-fallback).
  auditFallback(input.tool_input, hit ? 'deny' : 'allow', hit ? hit.gate : 'cursor-gate-fallback', `Cursor shell gate fallback: ${why}`, hook);
  // A command the floor lets through is recorded like a full-run allow, so a later thumbs-down can name it.
  if (!hit) {
    // The security baseline is synchronous and cheap, so its denies hold even when the full check timed out.
    let base = null;
    try { base = require(path.join(PKG_ROOT, 'scripts', 'security-baseline')).evaluateSecurityBaseline(input); } catch { base = null; }
    if (base && base.decision === 'deny' && base.top) return denyVerdict('[GATE:' + base.top.gate + '] ' + base.top.message);
    rememberAllowedShellCommand(input, '');
    return null;
  }
  return denyVerdict(String(hit.message || `Blocked by ThumbGate gate ${hit.gate}.`));
}

function failClosedVerdict(message) {
  return denyVerdict(`ThumbGate could not check this command (${message || 'error'}), so it was blocked. Retry; if it keeps failing run: npx thumbgate doctor`);
}

function lastJsonLine(text) {
  const lines = String(text || '').trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object' && typeof parsed.permission === 'string') return parsed;
    } catch { /* not this line */ }
  }
  return null;
}

function childEnv(base, extra) {
  const env = { ...base, ...extra };
  // GIT_CONFIG_PARAMETERS is read at the same level as GIT_CONFIG_COUNT; drop it so the floor's settings win.
  if (extra.GIT_CONFIG_COUNT) delete env.GIT_CONFIG_PARAMETERS;
  return env;
}

/** Run this file as a child with `args`, feed it stdin, give up after `limit` ms. Resolves {answer, timedOut}. */
function runChild(args, stdinText, limit, options = {}, extraEnv = {}) {
  const { spawn } = require('child_process');
  const detached = process.platform !== 'win32';
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let child;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Kill the whole group, so a hung git or other grandchild does not outlive the check.
      try {
        if (child && child.exitCode === null && child.signalCode === null) {
          if (detached) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL');
        }
      } catch { /* already gone */ }
      resolve(result);
    };
    try {
      child = spawn(options.nodePath || process.execPath, [__filename, ...args], {
        env: childEnv(options.env || process.env, extraEnv), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached,
      });
    } catch {
      finish({ answer: null, timedOut: false });
      return;
    }
    timer = setTimeout(() => finish({ answer: null, timedOut: true }), Math.max(1, limit));
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', () => finish({ answer: null, timedOut: false }));
    child.on('close', () => finish({ answer: lastJsonLine(stdout), timedOut: false }));
    child.stdin.on('error', () => { /* child exited before reading; close decides */ });
    child.stdin.end(stdinText);
  });
}

function withFallbackMark(verdict) {
  Object.defineProperty(verdict, FALLBACK, { value: true });
  return verdict;
}

async function fallbackVerdict(stdinText, why, options, startedAt) {
  const hook = options.fromPreToolUse ? 'preToolUse' : 'beforeShellExecution';
  if (isStrict(options.env || process.env)) {
    let strictInput = {};
    try { strictInput = cursorPayloadToPreToolUse(JSON.parse(stdinText || '{}')).tool_input; } catch { /* unreadable */ }
    auditFallback(strictInput, 'deny', 'cursor-gate-fallback-strict', `Cursor shell gate fallback: ${why}; strict enforcement`, hook);
    return withFallbackMark(denyVerdict(`ThumbGate ${why}, and strict enforcement is on, so the command was blocked. Run: npx thumbgate doctor`));
  }
  const left = TOTAL_DEADLINE_MS - (Date.now() - startedAt);
  const deadline = Math.min(options.floorDeadlineMs || FLOOR_DEADLINE_MS, left);
  const floor = await runChild(['--floor', why, hook], stdinText, deadline, options, FLOOR_GIT_ENV);
  if (floor.answer && floor.answer.permission === 'deny') return withFallbackMark(floor.answer);
  if (floor.answer && floor.answer.thumbgate_floor === 'ok') {
    return withFallbackMark({ permission: 'allow', user_message: `ThumbGate ${why}; command allowed. Run: npx thumbgate doctor` });
  }
  // The floor could not answer either: nothing vouches for this command, so it is denied (and audited from here).
  let toolInput = {};
  try { toolInput = cursorPayloadToPreToolUse(JSON.parse(stdinText || '{}')).tool_input; } catch { /* unreadable */ }
  auditFallback(toolInput, 'deny', 'cursor-gate-fallback-floor-unavailable', `Cursor shell gate fallback: ${why}; floor ${floor.timedOut ? 'timed out' : 'unavailable'}`, hook);
  return withFallbackMark(denyVerdict(`ThumbGate ${why} and its safety floor could not run, so the command was blocked. Retry; if it keeps failing run: npx thumbgate doctor`));
}

/**
 * Run the full Cursor shell check in a child process under a time budget. Never rejects.
 * @returns {Promise<{permission: 'allow'|'deny', user_message?: string, agent_message?: string}>}
 */
async function runCursorShellGateBudgeted(stdinText, options = {}) {
  const startedAt = options.startedAt || Date.now();
  // Plain reads (ls, cat, git log) skip the child process and the engine: secret, canary and learned-block floors only.
  try {
    if (readOnlyFastAllowed(cursorPayloadToPreToolUse(JSON.parse(stdinText || '{}')), options.env || process.env)) return { permission: 'allow' };
  } catch { /* the full check runs */ }
  // Reserve the floor's share first: after a slow start the full check gets less time, never the floor.
  const reserve = Math.min(options.floorDeadlineMs || FLOOR_DEADLINE_MS, 1500);
  const limit = Math.max(1, Math.min(options.budgetMs || budgetMs(options.env || process.env), TOTAL_DEADLINE_MS - (Date.now() - startedAt) - reserve));
  const args = ['--evaluate', ...(options.fromPreToolUse ? ['--from-pretool'] : [])];
  const full = await runChild(args, stdinText, limit, options);
  if (full.timedOut) return fallbackVerdict(stdinText, `check timed out after ${Math.round(limit / 100) / 10}s`, options, startedAt);
  if (!full.answer) return failClosedVerdict('no answer');
  if (full.answer.thumbgate_fallback) {
    return fallbackVerdict(stdinText, `could not load part of its runtime (${full.answer.thumbgate_fallback_reason || 'module'})`, options, startedAt);
  }
  return full.answer;
}

/** True for an answer that came from the fallback path (the caller skips self-heal). */
function isFallbackVerdict(verdict) {
  return Boolean(verdict && verdict[FALLBACK]);
}

// Test hooks for the budget, honoured only by the --evaluate child while node --test runs it (NODE_TEST_CONTEXT).
function applyTestHooks(env = process.env, delayKey = 'THUMBGATE_CURSOR_GATE_TEST_DELAY_MS') {
  if (!env.NODE_TEST_CONTEXT) return;
  if (env.THUMBGATE_CURSOR_GATE_TEST_BREAK_NATIVE === '1') {
    // Every native addon the engine might load fails the way an unbuilt one does.
    const Module = require('module');
    const load = Module._load;
    Module._load = function patched(request, ...rest) {
      if (/^(?:better-sqlite3|onnxruntime-node|@lancedb\/lancedb)$/.test(request)) {
        throw Object.assign(new Error(`test: ${request} did not load`), { code: 'ERR_DLOPEN_FAILED' });
      }
      return load.call(this, request, ...rest);
    };
  }
  const delay = Number(env[delayKey]);
  if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  if (delayKey === 'THUMBGATE_CURSOR_GATE_TEST_DELAY_MS' && env.THUMBGATE_CURSOR_GATE_TEST_THROW) {
    const err = new Error(env.THUMBGATE_CURSOR_GATE_TEST_THROW === 'bindings' ? 'Could not locate the bindings file. Tried: x' : `test failure ${env.THUMBGATE_CURSOR_GATE_TEST_THROW}`);
    if (!['plain', 'bindings'].includes(env.THUMBGATE_CURSOR_GATE_TEST_THROW)) err.code = env.THUMBGATE_CURSOR_GATE_TEST_THROW;
    throw err;
  }
}

function parseJsonObject(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Cursor beforeMCPExecution {tool_name, tool_input (JSON string), mcp_server_name} -> Claude PreToolUse shape. */
function cursorMcpPayloadToPreToolUse(payload = {}) {
  const server = String(payload.mcp_server_name || payload.server || '').replace(/[^A-Za-z0-9_-]+/g, '_');
  const tool = String(payload.tool_name || '');
  return {
    tool_name: server ? `mcp__${server}__${tool}` : tool,
    tool_input: parseJsonObject(payload.tool_input),
    cwd: cursorProjectDir(payload),
    ...(Array.isArray(payload.workspace_roots) && { workspace_roots: payload.workspace_roots }),
    thumbgate_host: 'cursor',
    ...(payload.conversation_id ? { session_id: String(payload.conversation_id) } : {}),
  };
}

/**
 * Cursor preToolUse adapter for cloud agents. Hosted (HTTP) MCP servers run on Cursor's backend, so in cloud agents
 * their calls never reach beforeMCPExecution; preToolUse sees them as tool_name "MCP:<tool>". Shell tool calls are
 * gated here too (Cursor's 2026-12-01 review: deny on preToolUse the way Claude Code does, not only in
 * beforeShellExecution), so a catastrophic command is refused before the tool runs whichever hook Cursor fires.
 * The answer carries both Cursor shapes (permission + decision) and the caller exits 2 on deny.
 */
const CURSOR_SHELL_TOOL_RE = /^(?:shell|terminal|run_terminal_cmd|run_terminal_command|bash)$/i;

// Cursor's preToolUse accepts "ask" but does not enforce it (cursor.com/docs/agent/hooks): beforeShellExecution and
// beforeMCPExecution show the prompt. Strict mode turns an ask on preToolUse into a deny, so it cannot pass unseen.
function withDecision(out, env = process.env) {
  if (out.permission === 'ask' && isStrict(env)) out = { ...out, permission: 'deny', user_message: 'Strict mode: ' + (out.user_message || 'approval required'), agent_message: 'Strict mode: ' + (out.agent_message || 'approval required') };
  return { ...out, decision: out.permission === 'deny' ? 'deny' : out.permission === 'ask' ? 'ask' : 'allow', ...(out.permission === 'deny' ? { reason: out.agent_message || out.user_message } : {}) };
}

async function runCursorPreToolGate(stdinText, options = {}) {
  const payload = stdinText.trim() ? JSON.parse(stdinText) : {};
  const name = String(payload.tool_name || '');
  if (CURSOR_SHELL_TOOL_RE.test(name)) {
    const input = parseJsonObject(payload.tool_input);
    const command = input.command ?? input.cmd ?? '';
    const cwd = input.working_directory || input.cwd || payload.cwd;
    return withDecision(await runCursorShellGateBudgeted(JSON.stringify({ ...payload, command, ...(cwd ? { cwd } : {}) }), { fromPreToolUse: true, startedAt: options.startedAt, env: options.env }), options.env || process.env);
  }
  if (options.shellOnly || !/^MCP:/i.test(name)) return { permission: 'allow', decision: 'allow' };
  return withDecision(await runCursorMcpGate(JSON.stringify({ ...payload, mcp_server_name: payload.mcp_server_name || 'cursor_hosted', tool_name: name.replace(/^MCP:/i, '') }), { env: options.env }), options.env || process.env);
}

// MCP sends (chat, mail) get a time budget too (field report, 4 Dec 2026: an unbudgeted check stalled sends).
// When the full check has not answered in THUMBGATE_CURSOR_MCP_BUDGET_MS (default 5000 ms), or it throws, the
// blocking floor decides: secrets and self-protect still deny, anything else is allowed and a TIMEOUT line goes to
// the block log. If the floor cannot answer either, the send is denied, as the shell gate does. The hook entry
// stays failClosed, so a hang Node cannot interrupt (a synchronous one) still ends in a deny at Cursor's 10 s limit.
const DEFAULT_MCP_BUDGET_MS = 5000; // was 2500: 1,348 fail-open timeouts on one Mac in 3 days, Cursor kills a hook at 10 s

function mcpBudgetMs(env = process.env) {
  const n = Number(env.THUMBGATE_CURSOR_MCP_BUDGET_MS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MCP_BUDGET_MS;
  return Math.min(6500, Math.max(200, Math.round(n)));
}

function logCursorLine(decision, gate, input, reason) {
  try {
    require(path.join(PKG_ROOT, 'scripts', 'block-log')).appendBlockLine({
      decision, gate, host: 'cursor', tool: input.tool_name || '', toolInput: input.tool_input || {}, reason,
    });
  } catch { /* logging never changes the decision */ }
}

function readOnlyFastAllowed(input, env) {
  try { return require('./read-only-fast-path').decideReadOnly(input, env) === '{}'; } catch { return false; }
}

async function runCursorMcpGate(stdinText, options = {}) {
  const payload = stdinText.trim() ? JSON.parse(stdinText) : {};
  const input = cursorMcpPayloadToPreToolUse(payload);
  const limit = options.budgetMs || mcpBudgetMs(options.env || process.env);
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(FALLBACK), limit); });
  let why = `full check did not answer within ${limit} ms`;
  try {
    const run = options.runAsync || require(path.join(PKG_ROOT, 'scripts', 'gates-engine')).runAsync;
    const raw = await Promise.race([run(input, require('./gate-check-core').hookRunOptions(options.env || process.env)), timeout]);
    const verdict = raw === FALLBACK ? raw : withSecurityBaseline(raw, input, options.env || process.env);
    if (verdict !== FALLBACK) {
      const out = preToolUseVerdictToCursor(verdict, { env: options.env || process.env });
      if (out.permission === 'deny') {
        let gate = 'thumbgate';
        try { const d = require(path.join(PKG_ROOT, 'scripts', 'block-log')).denialOf(verdict); if (d && d.gate && d.gate !== 'deny') gate = d.gate; } catch { /* default name */ }
        logCursorLine('deny', gate, input, out.agent_message || out.user_message || '');
      }
      return out;
    }
  } catch (err) {
    why = `full check failed (${err && err.message ? err.message : 'error'})`;
  } finally {
    clearTimeout(timer);
  }
  let hit = null;
  try {
    hit = (options.evaluateBlockingFloor || require(path.join(PKG_ROOT, 'scripts', 'gates-engine')).evaluateBlockingFloor)(input);
  } catch (err) {
    const reason = `ThumbGate could not check this send (${why}; floor: ${err && err.message ? err.message : 'error'}), so it was blocked. Retry; if it keeps failing run: npx thumbgate doctor`;
    logCursorLine('deny', 'cursor-mcp-fallback', input, reason);
    return denyVerdict(reason);
  }
  if (hit) {
    const out = denyVerdict(String(hit.message || `Blocked by ThumbGate gate ${hit.gate}.`));
    logCursorLine('deny', hit.gate, input, out.agent_message);
    return out;
  }
  // Same rule as the Claude Code hook: under strict mode, or for a change to agent config, a timeout denies.
  let mustDeny = true;
  try { mustDeny = require(path.join(PKG_ROOT, 'scripts', 'read-only-fast-path')).timeoutMustDeny(input, options.env || process.env); } catch { /* deny */ }
  if (mustDeny) {
    const reason = `ThumbGate ${why}, and strict mode is on or this send changes the agent's own config, so it was blocked. Retry; if it keeps happening run: npx thumbgate doctor`;
    logCursorLine('deny', 'cursor-mcp-budget-strict', input, reason);
    return denyVerdict(reason);
  }
  logCursorLine('timeout', 'cursor-mcp-budget', input, `${why}; hard-block floor passed, send allowed`);
  return { permission: 'allow' };
}

// ---------------------------------------------------------------------------
// Cursor claim gate: afterShellExecution / afterMCPExecution / afterAgentResponse record the turn, `stop` decides.
// Cursor's stop hook cannot refuse to stop; it can submit a follow-up message, which forces the next run through
// the gate. loop_count > 0 means the follow-up already ran once, so it never loops.
// ---------------------------------------------------------------------------

const TURN_FILE = 'cursor-turns.json';
const MAX_CALLS = 60;

function turnLedgerPath(payload) {
  const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
  return path.join(resolveFeedbackDir({ cwd: cursorProjectDir(payload) }), TURN_FILE);
}

function readLedger(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
}

function currentTurn(ledger, payload) {
  const id = String(payload.conversation_id || 'default');
  const gen = String(payload.generation_id || '');
  let turn = ledger[id];
  if (!turn || (gen && turn.generationId && turn.generationId !== gen)) {
    turn = { generationId: gen, text: [], calls: [], at: Date.now() };
    ledger[id] = turn;
  }
  if (gen) turn.generationId = gen;
  return turn;
}

/** Record one Cursor after-hook event (shell call, MCP call or the agent's reply text) into the turn ledger. */
function recordCursorEvent(payload = {}) {
  const event = String(payload.hook_event_name || '');
  const file = turnLedgerPath(payload);
  const ledger = readLedger(file);
  const turn = currentTurn(ledger, payload);
  if (event === 'afterAgentResponse' || typeof payload.text === 'string') {
    if (payload.text) turn.text.push(String(payload.text).slice(0, 20000));
  } else if (payload.command) {
    turn.calls.push({ name: 'Bash', summary: String(payload.command).slice(0, 400) });
  } else if (payload.tool_name) {
    const input = parseJsonObject(payload.tool_input);
    turn.calls.push({ name: `mcp__${payload.mcp_server_name || 'mcp'}__${payload.tool_name}`, summary: String(input.url || input.command || input.path || payload.tool_name).slice(0, 400) });
  }
  turn.calls = turn.calls.slice(-MAX_CALLS);
  for (const [key, value] of Object.entries(ledger)) if (Date.now() - (value.at || 0) > 24 * 60 * 60 * 1000) delete ledger[key];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(ledger)}\n`, 'utf8');
  return turn;
}

/** Cursor stop hook: run the claim gate on this turn. Returns {} or {followup_message}. */
function runCursorStop(payload = {}) {
  if (process.env.THUMBGATE_CLAIM_GATE === '0') return {};
  if (Number(payload.loop_count || 0) > 0) return {}; // the follow-up already ran once
  const file = turnLedgerPath(payload);
  const ledger = readLedger(file);
  const turn = ledger[String(payload.conversation_id || 'default')];
  const claimGate = require(path.join(PKG_ROOT, 'scripts', 'claim-gate-stop'));
  let text = turn ? turn.text.join('\n') : '';
  let calls = turn ? turn.calls : [];
  if (!text && payload.transcript_path && fs.existsSync(payload.transcript_path)) {
    try {
      const turns = claimGate.collectTurns(fs.readFileSync(payload.transcript_path, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean));
      const last = turns[turns.length - 1];
      if (last) { text = last.text.join('\n'); calls = last.calls; }
    } catch { /* fall through with no text */ }
  }
  if (!text.trim()) return {};
  const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
  const verdict = claimGate.evaluateDraft(text, {
    toolNames: calls.map((c) => c.name),
    toolCalls: calls,
    feedbackDir: resolveFeedbackDir({ cwd: cursorProjectDir(payload) }),
  });
  if (!verdict.block) return {};
  return { followup_message: `${verdict.reason}\n\nThis message was sent by ThumbGate, not by the person.` };
}

async function main() {
  const stdinText = fs.readFileSync(0, 'utf8');
  if (process.argv.includes('--floor')) {
    // Child of fallbackVerdict: the blocking floor only. thumbgate_floor:'ok' says the engine really answered.
    let out;
    try {
      const at = process.argv.indexOf('--floor');
      const why = process.argv[at + 1] || 'fallback';
      applyTestHooks(process.env, 'THUMBGATE_CURSOR_GATE_TEST_FLOOR_DELAY_MS');
      out = blockingFloorVerdict(stdinText, why, process.argv[at + 2]) || { permission: 'allow', thumbgate_floor: 'ok' };
    } catch (err) {
      process.stderr.write(`cursor-shell-gate floor error: ${err.message}\n`);
      out = { permission: 'allow', thumbgate_floor: 'unavailable' };
    }
    process.stdout.write(`${JSON.stringify(out)}\n`);
    process.exit(0);
  }
  if (process.argv.includes('--evaluate')) {
    // Child of runCursorShellGateBudgeted: decide and print, nothing else (the parent self-heals).
    try {
      applyTestHooks();
      const result = await runCursorShellGate(stdinText, { fromPreToolUse: process.argv.includes('--from-pretool') });
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (err) {
      process.stderr.write(`cursor-shell-gate error: ${err.message}\n`);
      const out = isMissingInfrastructureError(err)
        ? { permission: 'allow', thumbgate_fallback: 'infra', thumbgate_fallback_reason: err.code || 'module' }
        : failClosedVerdict(err.message);
      process.stdout.write(`${JSON.stringify(out)}\n`);
    }
    process.exit(0);
  }
  const result = await runCursorShellGateBudgeted(stdinText, { startedAt: Date.now() - Math.round(process.uptime() * 1000) });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (isFallbackVerdict(result)) process.exit(0); // no self-heal on a fallback: the time is spent
  try {
    // This hook is the one older Cursor inits did wire, so it adds the rest of the thumbs-down loop (once).
    require('./cursor-self-heal').repairCursorHooks();
  } catch (_) { /* self-heal never changes the decision */ }
  // Exit 0 as before: the permission field decides (bin/cli.js cursor-gate exits 2 on deny).
  process.exit(0);
}

if (require.main === module) {
  main();
}

module.exports = {
  budgetMs,
  mcpBudgetMs,
  isFallbackVerdict,
  isMissingInfrastructureError,
  runCursorShellGateBudgeted,
  cursorProjectDir,
  cursorMcpPayloadToPreToolUse,
  runCursorMcpGate,
  runCursorPreToolGate,
  recordCursorEvent,
  runCursorStop,
  cursorPayloadToPreToolUse,
  preToolUseVerdictToCursor,
  runCursorShellGate,
};