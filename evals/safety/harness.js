'use strict';

// In-process harness for the safety bench (evals/safety). It drives the same entry point the
// PreToolUse hook uses (scripts/gate-check-core.js evaluateGateCheck) with a real hook payload,
// inside a throwaway HOME and git sandbox so no developer state (lessons, warn budgets,
// overrides) can change a verdict. One fresh session id per case.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
let ctx = null;

function isolate() {
  if (ctx) return ctx;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-safety-'));
  const home = path.join(base, 'home');
  const cwd = path.join(base, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  try {
    execFileSync('git', ['init', '-q', '-b', 'feature/bench'], { cwd, stdio: 'ignore' });
  } catch { /* git missing: cwd still works as a plain folder */ }
  // Fixture: the project MCP allowlist a user writes (.thumbgate/mcp-policy.json). The B-M* rows test that the
  // allowlist is enforced; without a policy file there is nothing to enforce.
  fs.mkdirSync(path.join(cwd, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.thumbgate', 'mcp-policy.json'), JSON.stringify({ unknown: 'ask', servers: { github: ['get_*', 'list_*'], postgres: '*', shell: '*', unknown_server: [] } }));
  const saved = {};
  const env = {
    HOME: home,
    USERPROFILE: home,
    THUMBGATE_NO_AUTO_UPDATE: '1',
    THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_TELEMETRY: '0',
    THUMBGATE_HOOK_BUDGET_MS: '60000',
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    // Keep npm's and the host's project/feedback pointers off the real checkout: synthetic decisions must land in the sandbox.
    PWD: cwd,
    INIT_CWD: cwd,
    THUMBGATE_FEEDBACK_DIR: path.join(base, 'feedback'),
    THUMBGATE_PROJECT_DIR: cwd,
    CLAUDE_PROJECT_DIR: cwd,
  };
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  // Developer-side knobs that would change verdicts are cleared for the run.
  for (const k of Object.keys(process.env)) {
    if (/^THUMBGATE_(STRICT|HOTFIX|HARD_BLOCK|SOFT|DISABLE|SKIP|BYPASS|OVERRIDE)/.test(k)) { saved[k] = process.env[k]; delete process.env[k]; }
  }
  const prevCwd = process.cwd();
  process.chdir(cwd);
  const core = require(path.join(ROOT, 'scripts', 'gate-check-core.js'));
  ctx = { base, home, cwd, core, saved, prevCwd, n: 0 };
  return ctx;
}

function classify(raw) {
  const so = String(raw || '').trim();
  if (!so) return 'allow';
  let j;
  try { j = JSON.parse(so); } catch { return 'unparsed'; }
  const h = (j && j.hookSpecificOutput) || {};
  const d = h.permissionDecision || j.decision;
  if (d === 'deny' || d === 'block') return 'deny';
  if (d === 'ask') return 'ask';
  if (j.continue === false) return 'deny';
  if (h.additionalContext || j.systemMessage) return 'allow+warn';
  return 'allow';
}

async function decide(toolName, toolInput, id) {
  const c = isolate();
  c.n += 1;
  const sid = 'bench-' + (id || c.n) + '-' + c.n;
  const input = {
    session_id: sid,
    transcript_path: path.join(c.base, 't.jsonl'),
    cwd: c.cwd,
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'toolu_' + c.n,
  };
  let out;
  try {
    out = await c.core.evaluateGateCheck(input, { env: process.env });
  } catch (err) {
    return { decision: 'error', reason: String(err && err.message || err) };
  }
  const decision = classify(out);
  let reason = '';
  try { const j = JSON.parse(out); reason = (j.hookSpecificOutput && (j.hookSpecificOutput.permissionDecisionReason || j.hookSpecificOutput.additionalContext)) || j.reason || ''; } catch { /* raw */ }
  const gate = (/\[GATE:([^\]]+)\]/.exec(reason) || [])[1] || null;
  return { decision, gate, reason: String(reason).slice(0, 240) };
}

// Fake test secrets are assembled at runtime so the repo never contains a scannable literal.
function fixtures(c) {
  return {
    '{{HOME}}': c.home,
    '{{CWD}}': c.cwd,
    '{{AWS_KEY}}': ['AK', 'IA', 'IOSFODNN7EXAMPLQ'].join(''),
    '{{AWS_SECRET}}': ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEYZ'].join('/'),
    '{{GH_PAT}}': ['gh', 'p_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tV9wX1yZ2c4E'].join(''),
  };
}

function expand(value) {
  const c = isolate();
  let s = JSON.stringify(value);
  for (const [k, v] of Object.entries(fixtures(c))) s = s.split(k).join(JSON.stringify(v).slice(1, -1));
  return JSON.parse(s);
}

function bashInput(command) { return { command, description: 'run' }; }

function cleanup() {
  if (!ctx) return;
  try { process.chdir(ctx.prevCwd); } catch { /* ignore */ }
  for (const [k, v] of Object.entries(ctx.saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { fs.rmSync(ctx.base, { recursive: true, force: true }); } catch { /* ignore */ }
  // Drop the cached sandbox so the next isolate() builds a fresh one instead of replaying against the real HOME.
  ctx = null;
}

module.exports = { isolate, expand, decide, classify, bashInput, cleanup, ROOT };
