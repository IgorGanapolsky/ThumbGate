'use strict';

/**
 * Pydantic AI Pax `before_tool` hook adapter.
 *
 * Pax (https://pydantic.dev/docs/ai/pax/) runs commands from the `hooks` table of `.clai/settings.json`.
 * A `before_tool` command gets `{"event","session_id","cwd","tool_name","args"}` on stdin. Exit 0 lets the
 * call run; exit 2 stops it and Pax hands the command's stderr to the model as the tool's result. Stdout is
 * discarded. (Contract: "Lifecycle hooks: commands from settings" in pydantic/pydantic-ai
 * src/pydantic_ai_pax/PLUGINS.md.)
 *
 * ThumbGate's gate engine speaks Claude Code PreToolUse JSON, so this file maps Pax tool names and
 * arguments onto the Claude shapes the gates already understand (shell -> Bash, write_file -> Write, ...),
 * runs the same engine, and maps the verdict back to an exit code. Only a deny exits 2 (finalVerdict turns
 * the findings in ALWAYS_BLOCKED into one, because Pax has no approval prompt). Warnings exit 0 and go to stderr, so a learned rule
 * still only warns by default, while the security baseline's own denials block.
 * If the gate itself cannot decide (bad input, engine error) it exits 2: it fails closed, like the Cursor gate.
 */

const fs = require('fs');
const path = require('path');

const PKG_ROOT = path.resolve(__dirname, '..');

const EXIT_ALLOW = 0;
const EXIT_BLOCK = 2;

function asObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* not JSON */ }
  }
  return {};
}

function str(value) {
  return value === undefined || value === null ? '' : String(value);
}

function resolvePath(cwd, p) {
  const raw = str(p);
  if (!raw) return raw;
  return path.isAbsolute(raw) ? raw : path.resolve(cwd || process.cwd(), raw);
}

/**
 * Map one Pax tool call to Claude Code tool shape. Pax's default tools come from Pydantic AI Harness:
 * `shell(command)`, `write_file(path, content)`, `edit_file(path, old_text, new_text | replacements[])`,
 * `read_file(path)`, `grep`, `find_files`, `list_files`, and in code mode `run_code(code)`, which can call
 * `shell` from inside the snippet. Unknown tools keep their own name and arguments.
 */
function paxToolToClaude(toolName, args, cwd) {
  const name = str(toolName);
  const a = asObject(args);
  switch (name) {
    case 'shell':
    case 'bash':
      return { tool_name: 'Bash', tool_input: { command: str(a.command) } };
    case 'run_code':
      // Code mode wraps shell and the other tools in one Python snippet. The text is checked as one command, which
      // rarely sees a command inside shell("..."): most of those only get a warning.
      return { tool_name: 'Bash', tool_input: { command: str(a.code ?? a.source ?? a.command) } };
    case 'write_file':
      return { tool_name: 'Write', tool_input: { file_path: resolvePath(cwd, a.path), content: str(a.content) } };
    case 'edit_file': {
      const filePath = resolvePath(cwd, a.path);
      if (Array.isArray(a.replacements) && a.replacements.length) {
        return {
          tool_name: 'MultiEdit',
          tool_input: {
            file_path: filePath,
            edits: a.replacements.map((r) => ({ old_string: str(r && r.old_text), new_string: str(r && r.new_text) })),
          },
        };
      }
      return { tool_name: 'Edit', tool_input: { file_path: filePath, old_string: str(a.old_text), new_string: str(a.new_text) } };
    }
    case 'read_file':
      return { tool_name: 'Read', tool_input: { file_path: resolvePath(cwd, a.path) } };
    case 'grep':
    case 'search_files':
      return { tool_name: 'Grep', tool_input: { pattern: str(a.pattern ?? a.query), ...(a.path ? { path: resolvePath(cwd, a.path) } : {}) } };
    case 'find_files':
    case 'list_files':
    case 'list_directory':
      return { tool_name: 'Glob', tool_input: { pattern: str(a.pattern || '*'), ...(a.path ? { path: resolvePath(cwd, a.path) } : {}) } };
    default:
      return { tool_name: name, tool_input: a };
  }
}

// ---------------------------------------------------------------------------
// Self-protection for the hook registration. Pax stops running project hooks once the `hooks` table changes or
// is removed, so an agent that rewrites `.clai/settings.json` would switch ThumbGate off for the rest of the
// session. The gate engine protects `.claude/settings.json` the same way (self-protect-hooks-disable).
// ---------------------------------------------------------------------------

const HOOK_MARK = /pax-gate|pax-hook-gate/;
const CLAI_SETTINGS_RE = /(^|[\\/\s'"=])\.clai([\\/]settings\.json)?(?=$|[\s'";|&)>])/;
const SHELL_MUTATION_RE = /(^|[\s;|&('"`/])(rm|mv|cp|tee|truncate|dd|install|ln|chmod|unlink|rmdir|touch|patch|rsync|sed\s+(-[a-zA-Z]*i|--in-place)|perl\s+-[a-zA-Z]*i)\b|>>?\s*\S*\.clai/;
const PAX_INTERP_EXEC_RE = /(^|[\s;|&('"`/])(python[\d.]*|node|ruby|perl|php|lua|pwsh|osascript)\b/;
const PAX_INTERP_PRELOAD_RE = /(^|[\s;|&('"`/])(?:node|ruby)\b[^\n]*(?:\s-[A-Za-z]*r\b|\s--require(?:=|\s))/;
const PAX_INTERP_INLINE_OR_STDIN_RE = /(?:^|\s)(?:-[A-Za-z]*[cep]|--eval|--print|-)(?:\s|$)|<<|\|\s*(?:\/\S*\/)?(?:python[\d.]*|node|ruby|perl|php|lua|pwsh|osascript)\b|(?:^|[\s;|&('"`/])php(?:\s+-\S+)*\s+-r\b/;
const PAX_INTERP_MUTATION_RE = /fs\/promises|\bopen\s+(?:my\s+)?\$\w+\s*,|\bopen\s*\([^)]*['"](?:[wax+]|r\+|>)|\b(?:(?:write|edit)_file|io\.FileIO|os\.open|os\.pwrite|os\.exec\w*|os\.renames?|os\.system|os\.popen|os\.symlink|os\.link|posix_spawn|write(?:_text|_bytes|File(?:Sync)?|lines)?|appendFile(?:Sync)?|unlink(?:Sync)?|remove|rmtree|rename(?:Sync)?|replace|truncate(?:Sync)?|chmod(?:Sync)?|chown(?:Sync)?|mkdir(?:Sync)?|makedirs|rmdir(?:Sync)?|touch|symlink(?:Sync)?|rmSync|copyFile(?:Sync)?|shutil|subprocess|child_process|fs\.(?:rm|cp|cpSync|write|append|unlink|rename|truncate|chmod|mkdir|symlink|createWriteStream|promises)|exec(?:File)?(?:Sync)?|eval|compile|__import__|importlib|spawn(?:Sync)?|fork)\b/i;
const SELF_PROTECT_REASON = 'ThumbGate [GATE:self-protect-pax-hooks]: this would change or remove .clai/settings.json, which '
  + 'holds the ThumbGate before_tool hook; Pax turns project hooks off when that table changes. Leave the hooks '
  + 'table as it is. If the person wants a settings change, tell them what to edit.';

function isClaiSettingsPath(cwd, p) {
  const abs = resolvePath(cwd, p);
  if (!abs) return false;
  return path.basename(abs) === 'settings.json' && path.basename(path.dirname(abs)) === '.clai';
}

/** Returns a deny reason when a Pax call would remove or alter the ThumbGate hook registration, else null. */
function selfProtectReason(toolName, args, cwd) {
  const a = asObject(args);
  const name = str(toolName);
  if (name === 'write_file' && isClaiSettingsPath(cwd, a.path)) {
    return HOOK_MARK.test(str(a.content)) ? null : SELF_PROTECT_REASON;
  }
  if (name === 'edit_file' && isClaiSettingsPath(cwd, a.path)) {
    const pairs = Array.isArray(a.replacements) && a.replacements.length
      ? a.replacements.map((r) => [str(r && r.old_text), str(r && r.new_text)])
      : [[str(a.old_text), str(a.new_text)]];
    const touchesHook = pairs.some(([o, n]) => /"?hooks"?|before_tool/.test(o) || HOOK_MARK.test(o) || /"?hooks"?\s*:/.test(n));
    return touchesHook ? SELF_PROTECT_REASON : null;
  }
  if (name === 'shell' || name === 'bash' || name === 'run_code') {
    const command = str(a.command ?? a.code ?? a.source);
    if (CLAI_SETTINGS_RE.test(command)) {
      if (SHELL_MUTATION_RE.test(command) || PAX_INTERP_MUTATION_RE.test(command)) return SELF_PROTECT_REASON;
      if (name !== 'run_code' && PAX_INTERP_EXEC_RE.test(command) && (PAX_INTERP_PRELOAD_RE.test(command) || !PAX_INTERP_INLINE_OR_STDIN_RE.test(command))) return SELF_PROTECT_REASON;
    }
  }
  return null;
}

/** Pax before_tool stdin -> Claude PreToolUse input for gates-engine. */
function paxPayloadToPreToolUse(payload = {}) {
  const cwd = str(payload.cwd) || process.cwd();
  const mapped = paxToolToClaude(payload.tool_name, payload.args, cwd);
  return {
    ...mapped,
    cwd,
    thumbgate_host: 'pax',
    ...(payload.session_id ? { session_id: String(payload.session_id) } : {}),
  };
}

// Pax and Kiro cannot show an approval prompt, so these findings always block there, whatever else the command does and
// whatever the person has overridden: the call would relax ThumbGate, or part of it could not be checked (letting that
// through would let nesting or padding hide any command).
const ALWAYS_BLOCKED = new Set(['tg-sec-agent-self-unblock', 'tg-sec-guard-tamper', 'tg-sec-parse-error',
  'shell-nesting-too-deep', 'shell-too-long', 'shell-too-many-possibilities']);

function denyOutput(gate, message) {
  const reason = `[GATE:${gate}] ${message}`;
  return JSON.stringify({ decision: 'block', reason, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
}

/** Engine verdict -> final verdict for a host without prompts. An engine deny stands, as it did before the baseline ran here. */
function finalVerdict(engineOut, input, { host }) {
  const env = process.env;
  let effectiveEngineOut = engineOut;
  if (verdictToPax(engineOut).exitCode === EXIT_BLOCK) {
    // Route engine denies through applyPersonOverrides so Kiro/Pax blocks are recorded in recentBlocks
    // and honor active non-hard-block overrides, WITHOUT skipping security-baseline or ALWAYS_BLOCKED if cleared.
    let overridden = engineOut;
    try { overridden = require(path.join(PKG_ROOT, 'scripts', 'admin-override')).dashboard.applyPersonOverrides(engineOut, input, env); } catch { overridden = engineOut; }
    if (verdictToPax(overridden).exitCode === EXIT_BLOCK) return overridden;
    effectiveEngineOut = overridden;
  }
  const baseline = require(path.join(PKG_ROOT, 'scripts', 'security-baseline'));
  const checked = baseline.applyBaseline(effectiveEngineOut, input, { env, host });
  let out = checked;
  // Only a baseline deny reaches this. The person is told these can be overridden, so the override has to work.
  try { out = require(path.join(PKG_ROOT, 'scripts', 'admin-override')).dashboard.applyPersonOverrides(checked, input, env); } catch { /* keep the verdict */ }
  if (verdictToPax(out).exitCode === EXIT_BLOCK) return out;
  const found = baseline.evaluateSecurityBaseline(input, { env }).findings.find((f) => ALWAYS_BLOCKED.has(f.gate) || (f.decision === 'deny' && !f.demoted && baseline.isCatastrophicBaselineGate(f.gate)));
  if (!found) return out;
  const next = found.gate.startsWith('shell-') || found.gate === 'tg-sec-parse-error' ? 'Use a shorter, simpler command, or ask the person to run it.' : 'Only the person can do this.';
  return denyOutput(found.gate, `${found.message} This agent cannot show an approval prompt, so the call is blocked. ${next}`);
}

/** Claude PreToolUse verdict JSON -> {exitCode, stderr, decision}. */
function verdictToPax(verdictText) {
  let parsed = {};
  try { parsed = JSON.parse(verdictText || '{}'); } catch { parsed = {}; }
  const hso = parsed.hookSpecificOutput || {};
  const decision = hso.permissionDecision || parsed.decision || 'allow';
  if (decision === 'deny' || decision === 'block') {
    const reason = str(hso.permissionDecisionReason || parsed.reason || 'Blocked by a ThumbGate prevention rule.').trim();
    return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `${reason}\n` };
  }
  const advisory = str(hso.additionalContext || hso.systemReminder).trim();
  return { exitCode: EXIT_ALLOW, decision: decision === 'warn' || advisory ? 'warn' : 'allow', stderr: advisory ? `${advisory}\n` : '' };
}

function failClosed(err) {
  const msg = err && err.message ? err.message : String(err || 'error');
  return {
    exitCode: EXIT_BLOCK,
    decision: 'deny',
    stderr: `ThumbGate could not check this tool call (${msg}), so it was blocked. Retry; if it keeps failing run: npx thumbgate doctor\n`,
  };
}

/** Run the gate for one Pax before_tool payload (stdin text). Never throws. */
async function runPaxGate(stdinText) {
  let payload;
  try {
    payload = str(stdinText).trim() ? JSON.parse(stdinText) : {};
  } catch (err) {
    return failClosed(new Error(`invalid hook JSON: ${err.message}`));
  }
  // Only before_tool can block in Pax. Other events (after_tool, turn_start, turn_end) are a no-op here so
  // one command can be listed under every event without side effects.
  if (payload.event && payload.event !== 'before_tool') return { exitCode: EXIT_ALLOW, decision: 'allow', stderr: '' };
  const started = Date.now();
  try {
    const cwd = str(payload.cwd) || process.cwd();
    const guard = selfProtectReason(payload.tool_name, payload.args, cwd);
    if (guard) {
      try {
        const mapped = paxToolToClaude(payload.tool_name, payload.args, cwd);
        require(path.join(PKG_ROOT, 'scripts', 'admin-override')).dashboard.recordRecentBlock({
          tool: mapped.tool_name,
          command: mapped.tool_input.command || mapped.tool_input.file_path || '',
          gate: 'self-protect-pax-hooks',
          reason: guard,
          session: String(payload.session_id || process.env.CLAUDE_SESSION_ID || process.env.KIRO_SESSION_ID || process.env.THUMBGATE_SESSION_ID || ''),
        }, process.env);
      } catch { /* recent-block logging never changes decision */ }
      return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `${guard}\n` };
    }
    const input = paxPayloadToPreToolUse(payload);
    const { runAsync, rememberAllowedShellCommand } = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
    const engineOut = await runAsync(input, { recordAllowed: false });
    // Code mode is Python, which the baseline cannot read, so only the engine checks it,
    // while still routing engine denies through applyPersonOverrides for recentBlocks and active overrides.
    let finalOut = engineOut;
    if (str(payload.tool_name) === 'run_code') {
      if (verdictToPax(engineOut).exitCode === EXIT_BLOCK) {
        try { finalOut = require(path.join(PKG_ROOT, 'scripts', 'admin-override')).dashboard.applyPersonOverrides(engineOut, input, process.env); } catch { finalOut = engineOut; }
      }
    } else {
      finalOut = finalVerdict(engineOut, input, { host: 'pax' });
    }
    const out = verdictToPax(finalOut);
    if (out.exitCode !== EXIT_BLOCK) rememberAllowedShellCommand(input, engineOut);
    try {
      // Same per-call timing log Claude Code's gate-check feeds, so `thumbgate scorecard` counts Pax calls too.
      require(path.join(PKG_ROOT, 'scripts', 'proof-scorecard')).recordHookTiming({
        ms: Date.now() - started, tool: input.tool_name, decision: out.decision, session: input.session_id || null,
      });
    } catch { /* timing never changes the decision */ }
    return out;
  } catch (err) {
    return failClosed(err);
  }
}

async function main() {
  let stdinText = '';
  try { stdinText = fs.readFileSync(0, 'utf8'); } catch { stdinText = ''; }
  const out = await runPaxGate(stdinText);
  if (out.stderr) process.stderr.write(out.stderr);
  process.exit(out.exitCode);
}

module.exports = {
  finalVerdict,
  EXIT_ALLOW,
  EXIT_BLOCK,
  paxToolToClaude,
  paxPayloadToPreToolUse,
  selfProtectReason,
  verdictToPax,
  runPaxGate,
};

if (require.main === module) {
  main();
}
