'use strict';

/**
 * Kiro hook adapters: a PreToolUse gate, a Prompt Submit thumbs capture, and a steering export.
 *
 * Kiro runs command hooks from `.kiro/hooks/*.json` (https://kiro.dev/docs/hooks/). A PreToolUse command gets
 * `{hook_event_name, cwd, session_id, tool_name, tool_input}` on stdin; a non-zero exit blocks the tool call
 * and stderr goes to the agent. A Prompt Submit command gets the typed prompt in the USER_PROMPT variable;
 * on exit 0 its stdout is added to the agent's context.
 *
 * The gate reuses the Claude-shaped engine through the same verdict mapping as the Pax adapter.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PKG_ROOT = path.resolve(__dirname, '..');
const EXIT_ALLOW = 0;
const EXIT_BLOCK = 2;

const SHELL_TOOL = /^(?:shell|bash|execute_?bash|run_?command|run_in_terminal)$/i;
const WRITE_TOOL = /^(?:fs_?write|write|write_?file|create_?file)$/i;
const EDIT_TOOL = /^(?:str_?replace|edit|edit_?file|fs_?edit)$/i;
const READ_TOOL = /^(?:fs_?read|read|read_?file|read_?code)$/i;

function str(v) { return v === undefined || v === null ? '' : String(v); }

function obj(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  return {};
}

function firstOf(a, keys) {
  for (const k of keys) if (a[k] !== undefined && a[k] !== null) return str(a[k]);
  return '';
}

/** Map one Kiro tool call onto the Claude tool shape the gates understand. Unknown tools keep their own name. */
function kiroToolToClaude(toolName, toolInput) {
  const name = str(toolName);
  const a = obj(toolInput);
  if (SHELL_TOOL.test(name)) return { tool_name: 'Bash', tool_input: { command: firstOf(a, ['command', 'cmd']) } };
  const file = firstOf(a, ['path', 'file_path', 'filePath', 'target']);
  if (WRITE_TOOL.test(name)) return { tool_name: 'Write', tool_input: { file_path: file, content: firstOf(a, ['content', 'file_text', 'text', 'new_str', 'new_string', 'newStr']) } };
  if (EDIT_TOOL.test(name)) {
    return { tool_name: 'Edit', tool_input: { file_path: file, old_string: firstOf(a, ['old_str', 'old_string', 'oldStr']), new_string: firstOf(a, ['new_str', 'new_string', 'newStr']) } };
  }
  if (READ_TOOL.test(name)) return { tool_name: 'Read', tool_input: { file_path: file } };
  return { tool_name: name, tool_input: a };
}

const HOST_EVENTS_FILE = 'host-events.jsonl';

/** One line per Kiro capture or gate check, so `thumbgate compass` can say whether Kiro is wired and firing. Never throws. */
function recordHostEvent(cwd, event) {
  try {
    const { resolveFeedbackDir } = require('./feedback-paths');
    const dir = resolveFeedbackDir({ cwd: cwd || process.cwd() });
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, HOST_EVENTS_FILE), `${JSON.stringify({ at: new Date().toISOString(), host: 'kiro', ...event })}\n`);
  } catch { /* counting never changes a decision */ }
}

/** Counts for one host from host-events.jsonl: { captures, gateChecks, blocks }. */
function hostCounts(feedbackDir, host = 'kiro') {
  const counts = { captures: 0, gateChecks: 0, blocks: 0 };
  let text = '';
  try { text = fs.readFileSync(path.join(feedbackDir, HOST_EVENTS_FILE), 'utf8'); } catch { return counts; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.host !== host) continue;
    if (row.kind === 'capture') counts.captures += 1;
    if (row.kind === 'gate') { counts.gateChecks += 1; if (row.decision === 'deny') counts.blocks += 1; }
  }
  return counts;
}

function failClosed(err) {
  const msg = err && err.message ? err.message : String(err || 'error');
  return {
    exitCode: EXIT_BLOCK,
    decision: 'deny',
    stderr: `ThumbGate could not check this tool call (${msg}), so it was blocked. Retry once; if it keeps failing, ask the person to run \`thumbgate doctor\` in their own terminal.\n`,
  };
}

// Best effort, not a sandbox: the person owns the hook file and the CLI (init) rewrites it; the agent should not.
// Any write or edit under .kiro/hooks (paths normalised against cwd, so ../ and ./ tricks resolve) is denied with no
// content exception. A shell command that names .kiro and either mutates files or runs an interpreter or a git
// restore is denied too.
const { SHELL_MUTATION_RE: SHELL_FILE_MUTATION_RE, INTERP_EXEC_RE } = require('./pax-hook-gate');
const KIRO_NAME_RE = /(^|[^A-Za-z0-9_])\.kiro(?=$|[^A-Za-z0-9_])/i;
// Strict fail-closed allowlist for inline Python mentioning .kiro: ONLY a single, unchained, unpiped
// `python3 -c "..."` call (with an optional shell-metacharacter-free executable path) with ASCII-only text,
// zero dunders, strictly allowlisted pure-data imports, zero reflection/exec/write tokens, and strictly
// direct read-only literal `open(...)` calls that never target `.kiro`.
const SINGLE_INLINE_PYTHON_RE = /^\s*(?:(?:\/[A-Za-z0-9._+-]+)+\/)?python[\d.]*\s+-c\s+(['"])([\s\S]*)\1\s*$/;
const PY_ALLOWED_IMPORTS = new Set(['json', 're', 'math', 'csv']);
const PY_DISALLOWED_TOKEN_RE = /__|\bopen\b(?!\s*\()|\bfile\s*=|\.(?:buffer|raw|detach)\b|\b(?:codecs|types|sys|_sys|modules|os|io|shutil|subprocess|pty|ctypes|posix|pathlib|importlib|execl\w*|execv\w*|spawn\w*|posix_spawn\w*|fork|fdopen|copy\w*|move|Popen|getattr|setattr|delattr|globals|locals|vars|eval|exec|compile|breakpoint|input|write(?:_text|_bytes|lines)?|unlink|remove|rmtree|rename|replace|truncate|chmod|chown|mkdir|makedirs|rmdir|touch|symlink|link|system|popen|FileIO|inplace)\b/i;
const SELF_PROTECT_REASON = 'ThumbGate [GATE:self-protect-kiro-hooks]: this would change or remove the ThumbGate hooks in .kiro/hooks. '
  + 'Leave them as they are. If the person wants a change, tell them what to edit.';

/**
 * Strip the data body ONLY when the entire command is a single plain document-writing heredoc
 * with an EXPLICITLY QUOTED delimiter (`cat <<'EOF' > /tmp/handoff.md` or `cat > /tmp/handoff.md <<'EOF'`)
 * so POSIX bash performs zero `$()` / backtick expansion, with no pipes, chaining, backslashes,
 * interpreters, `.kiro` target, or non-blank trailing lines after the closing delimiter.
 */
function stripPlainDocumentHeredocBody(cmd) {
  const lines = String(cmd || '').split(/\r?\n/);
  if (lines.length < 3) return cmd;
  const header = lines[0].trim();
  if (KIRO_NAME_RE.test(header) || /[;|&`$()\\]/.test(header)) return cmd;
  const m = /^cat\s+(?:(<<-?)\s*(['"])([A-Za-z_][A-Za-z0-9_-]*)\2\s*>>?\s*[A-Za-z0-9_./+:-]+|>>?\s*[A-Za-z0-9_./+:-]+\s+(<<-?)\s*(['"])([A-Za-z_][A-Za-z0-9_-]*)\5)$/.exec(header);
  if (!m) return cmd;
  const op = m[1] || m[4];
  const delim = m[3] || m[6];
  const isClose = (l) => (op === '<<-' ? l.replace(/^\t+/, '') === delim : l === delim);
  const closeIdx = lines.findIndex((l, idx) => idx > 0 && isClose(l));
  if (closeIdx === -1) return cmd;
  // Nothing non-blank may follow the closing delimiter (blocks `cat <<'EOF' > /tmp/x\n...\nEOF\nbash /tmp/x`).
  if (lines.slice(closeIdx + 1).some((l) => l.trim() !== '')) return cmd;
  return `${lines[0]}\n${lines[closeIdx]}`;
}

/** True when inline Python imports any module outside the strict read-only pure-data allowlist. */
function hasDisallowedPythonImport(body) {
  let disallowed = false;
  const remainder = body.replace(
    /\bfrom\s+([A-Za-z0-9_.]+)\s+import\b|\bimport\s+([^\n;#:]+)/g,
    (full, fromMod, impList) => {
      if (fromMod) {
        const root = String(fromMod).split('.')[0];
        if (!root || !PY_ALLOWED_IMPORTS.has(root)) disallowed = true;
        return ' ';
      }
      const parts = String(impList || '').split(',');
      for (const part of parts) {
        const mod = part.trim().split(/\s+/)[0].split('.')[0];
        if (!mod || !PY_ALLOWED_IMPORTS.has(mod)) disallowed = true;
      }
      return ' ';
    }
  );
  // Fail closed if any `import` token remained unmatched (e.g. `from . import`, `import\nos`).
  return disallowed || /\bimport\b/.test(remainder);
}

/** True when any open(...) call in inline Python is not a literal read-only non-.kiro path. */
function hasNonReadOnlyOpen(body) {
  const STRICT_LITERAL_READ_OPEN = /^open\s*\(\s*(?:'([^'()\\]+)'|"([^"()\\]+)")(?:\s*,\s*(?:'r[bt]?'|"r[bt]?"))?\s*\)/;
  for (const m of body.matchAll(/\bopen\b/g)) {
    const ok = STRICT_LITERAL_READ_OPEN.exec(body.slice(m.index));
    if (!ok) return true;
    const targetPath = ok[1] || ok[2] || '';
    if (!targetPath || /\.kiro/i.test(targetPath)) return true;
  }
  return false;
}

/** Deny reason when a Kiro call would rewrite or delete the ThumbGate hooks, else null. */
function selfProtectReason(toolName, toolInput, cwd = process.cwd()) {
  const mapped = kiroToolToClaude(toolName, toolInput);
  const a = mapped.tool_input;
  if (mapped.tool_name === 'Bash') {
    const rawCmd = str(a.command);
    const stripped = stripPlainDocumentHeredocBody(rawCmd);
    // Normalize POSIX backslash-newline line continuations after heredoc stripping so
    // `sed \\\n -i ...` and `git \\\n checkout ...` are matched cleanly while raw trailing-`\`
    // heredoc headers remain rejected by stripPlainDocumentHeredocBody.
    const c = stripped.replace(/\\\r?\n/g, ' ');
    if (!KIRO_NAME_RE.test(c)) return null;
    // Check strict single-command inline Python allowlist BEFORE SHELL_FILE_MUTATION_RE so valid
    // Python comparisons (`len(d) > 0`) or strings (`'find'`, `'install'`) inside a pure-data
    // `python3 -c "..."` snippet (with zero shell redirection, chaining, or piping) are not false-blocked.
    const py = SINGLE_INLINE_PYTHON_RE.exec(stripped);
    if (py) {
      const quote = py[1];
      const body = py[2];
      // Reject non-ASCII (blocks Python 3 NFKC homoglyph identifiers such as fullwidth `ｏｐｅｎ`),
      // backslashes in either quote style, and embedded quotes/shell expansion.
      if (/[^\x00-\x7f]/.test(body)) return SELF_PROTECT_REASON;
      if (quote === '"' ? /["\\`$]/.test(body) : /['\\]/.test(body)) return SELF_PROTECT_REASON;
      if (PY_DISALLOWED_TOKEN_RE.test(body) || hasDisallowedPythonImport(body) || hasNonReadOnlyOpen(body)) return SELF_PROTECT_REASON;
      return null;
    }
    if (SHELL_FILE_MUTATION_RE.test(c) || INTERP_EXEC_RE.test(c)) return SELF_PROTECT_REASON;
    return null;
  }
  if (mapped.tool_name === 'Write' || mapped.tool_name === 'Edit') {
    const raw = str(a.file_path).replace(/\\/g, '/');
    if (!raw) return null;
    const abs = path.posix.normalize(raw.startsWith('/') ? raw : `${str(cwd).replace(/\\/g, '/')}/${raw}`);
    return /(^|\/)\.kiro(\/hooks(\/|$)|$)/i.test(abs) ? SELF_PROTECT_REASON : null;
  }
  return null;
}

/** "PreToolUse", "preToolUse", "pre_tool_use" and "Pre Tool Use" all name the same event. */
function eventKey(name) { return str(name).toLowerCase().replace(/[^a-z]/g, ''); }

/** Run the gate for one Kiro PreToolUse payload (stdin text). Never throws. */
async function runKiroGate(stdinText) {
  let payload;
  try {
    payload = str(stdinText).trim() ? JSON.parse(stdinText) : {};
  } catch (err) {
    recordHostEvent(process.cwd(), { kind: 'gate', decision: 'deny', error: true });
    return failClosed(new Error(`invalid hook JSON: ${err.message}`));
  }
  if (payload.hook_event_name && eventKey(payload.hook_event_name) !== 'pretooluse') return { exitCode: EXIT_ALLOW, decision: 'allow', stderr: '' };
  if (!str(payload.tool_name).trim()) recordHostEvent(payload.cwd, { kind: 'gate', decision: 'deny', error: true });
  if (!str(payload.tool_name).trim()) return failClosed(new Error('hook payload has no tool_name'));
  try {
    const cwd = str(payload.cwd) || process.cwd();
    const adminOverride = require(path.join(PKG_ROOT, 'scripts', 'admin-override'));
    const sessionId = adminOverride.dashboard.resolveSessionId(
      { session_id: payload.session_id, thumbgate_host: 'kiro' },
      process.env
    );
    const guard = selfProtectReason(payload.tool_name, payload.tool_input, cwd);
    if (guard) {
      recordHostEvent(cwd, { kind: 'gate', decision: 'deny', guard: 'self-protect' });
      try {
        const mapped = kiroToolToClaude(payload.tool_name, payload.tool_input);
        const cmd = mapped.tool_input.command || mapped.tool_input.file_path || '';
        adminOverride.dashboard.recordRecentBlock({
          tool: mapped.tool_name,
          command: cmd,
          gate: 'self-protect-kiro-hooks',
          reason: guard,
          session: sessionId,
        }, process.env);
      } catch { /* recent-block logging never changes decision */ }
      return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `${guard}\n` };
    }
    const input = {
      ...kiroToolToClaude(payload.tool_name, payload.tool_input),
      cwd,
      thumbgate_host: 'kiro',
      ...(sessionId ? { session_id: sessionId } : {}),
    };
    const { runAsync, rememberAllowedShellCommand } = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
    const { verdictToPax, finalVerdict } = require('./pax-hook-gate');
    const engineOut = await runAsync(input, { recordAllowed: false });
    const out = verdictToPax(finalVerdict(engineOut, input, { host: 'kiro' }));
    if (out.exitCode !== EXIT_BLOCK) rememberAllowedShellCommand(input, engineOut);
    recordHostEvent(cwd, { kind: 'gate', decision: out.decision });
    return out;
  } catch (err) {
    recordHostEvent(payload && payload.cwd, { kind: 'gate', decision: 'deny', error: true });
    return failClosed(err);
  }
}

// "+1" and "-1" count only as the whole prompt: "-1 is wrong, use index 0" is a normal message.
const PLUS_MINUS_ONLY = /^\s*(?:\+1|-1)[\s.!]*$/;
function isExplicitThumb(text, signal) {
  if (!signal || !signal.explicit) return false;
  if (/^\s*[+-]1/.test(text)) return PLUS_MINUS_ONLY.test(text);
  return true;
}

// Person-typed recovery prompts (override, protected-file approval, break glass): aligned with scripts/person-approval.js
// OVERRIDE_FILLER so natural human phrasings are forwarded to hook-auto-capture for strict validation.
const OVERRIDE_PROMPT = /(?:^\s*(?:thumbgate\s+)?(?:approve\b|break[\s-]?glass\b|(?:(?:ok(?:ay)?|yes|yep|yeah|sure|please|thanks?|go\s+ahead(?:\s+and)?|just|now|then|you\s+can|you\s+may|i\s+authorize\s+you\s+to|i\s+approve|approved|do\s+(?:the|an?)|make\s+the|run\s+the|use\s+the)[,.!:;\s]+)*(?:an?\s+|the\s+)?(?:admin(?:istrator)?\s+)?(?:override|unblock)\b)|\badmin(?:istrator)?\s+override[\s,!.;:—–-]+go\s+ahead\b|^\s*(?:please\s+)?(?:remove|clear|lift)\s+(?:all\s+(?:the\s+)?|the\s+|this\s+|that\s+)?(?:blocks?|gates?)(?:\s+(?:please|now|and\s+retry))?\s*[.!]?\s*$)/i;
const BARE_DOWN = /^\s*(?:👎|:-1:|-1|thumbs?\s*down)[\s.!]*$/i;
const BARE_UP = /^\s*(?:👍|:\+1:|\+1|thumbs?\s*up)[\s.!]*$/i;
// The CLI, not the capture_feedback MCP tool: the hook runs through `thumbgate`, so it is there even when Kiro has no ThumbGate tools.
const saveReason = (signal, flag, what) => `thumbgate capture --feedback=${signal} --context="<what happened>" --${flag}="<${what}>"`;

/**
 * Prompt Submit: store a typed thumbs up or down exactly like Claude Code's capture, and on a bare thumb
 * add one line to the agent's context saying how to save the reason. Returns the text for stdout (may be empty).
 */
function runKiroCapture({ prompt, sessionId = '', cwd = process.cwd(), cli = path.join(PKG_ROOT, 'bin', 'cli.js'), spawn = spawnSync } = {}) {
  const text = str(prompt);
  if (!text.trim()) return { exitCode: EXIT_ALLOW, stdout: '' };
  const { classifyPrompt } = require('./kiro-thumbs-loop');
  const signal = classifyPrompt(text);
  // "go ahead" and similar release a thumbs-down hold; the shared capture handler owns that, so forward them too.
  let release = false;
  try { release = require('./send-gate').isReleasePrompt(text); } catch { release = false; }
  const thumb = isExplicitThumb(text, signal);
  // "admin override, go ahead" and "override <id> for 1h: <reason>" are recovery prompts the shared handler grants;
  // leave explicit thumbs ("thumbs down, the admin override is broken") and hold-release prompts ("clear all holds")
  // to their own handlers instead of hijacking them as override-only prompts.
  const override = !thumb && !/\bholds?\b/i.test(text) && OVERRIDE_PROMPT.test(text);
  if (!thumb && !release && !override) return { exitCode: EXIT_ALLOW, stdout: '' };
  const input = JSON.stringify({ prompt: text, cwd, hook_event_name: 'UserPromptSubmit', thumbgate_host: 'kiro', ...(sessionId ? { session_id: String(sessionId) } : {}) });
  const child = spawn(process.execPath, [cli, 'hook-auto-capture'], { input, cwd, env: process.env, encoding: 'utf8', timeout: 14000 });
  if (override && !thumb) {
    if (!child || child.error || child.signal || child.status !== 0) {
      return { exitCode: EXIT_ALLOW, stdout: 'ThumbGate could not process that override request. Retry "admin override, go ahead" or run `thumbgate doctor` in your own terminal.\n' };
    }
    return { exitCode: EXIT_ALLOW, stdout: str(child.stdout) };
  }
  if (!thumb) return { exitCode: EXIT_ALLOW, stdout: '' };
  if (!child || child.error || child.signal || child.status !== 0) {
    return { exitCode: EXIT_ALLOW, stdout: `ThumbGate could not store that thumbs ${signal.signal}. Tell the person it was not saved.\n` };
  }
  recordHostEvent(cwd, { kind: 'capture', signal: signal.signal });
  const ack = `ThumbGate stored a thumbs ${signal.signal}.`;
  if (BARE_DOWN.test(text)) {
    return { exitCode: EXIT_ALLOW, stdout: `${ack} Ask the person one short question: "What should I do instead?" Then save the answer by running: ${saveReason('down', 'what-to-change', 'what to do instead')}\n` };
  }
  if (BARE_UP.test(text)) {
    return { exitCode: EXIT_ALLOW, stdout: `${ack} If you know what earned it, save that by running: ${saveReason('up', 'what-worked', 'what to keep doing')}\n` };
  }
  return { exitCode: EXIT_ALLOW, stdout: `${ack}\n` };
}

const STEERING_HEADER = ['---', 'inclusion: always', '---', '', '# ThumbGate lessons', '',
  'Generated by `thumbgate kiro-sync-steering` from stored thumbs. Do not edit; it is rewritten.', ''];

/** Build the steering text from searchLessons() results. Pure, so it can be tested without a store. */
function buildSteering(results = [], { limit = 20 } = {}) {
  // The SQLite backend returns flat records (signal, context, whatToChange) instead of nested `lesson` objects.
  const rows = results.filter(Boolean).map((r) => (r.lesson ? r : {
    ...r,
    lesson: { howToAvoid: r.whatToChange, whatWorked: r.whatWorked, summary: r.context || r.title },
    tags: [...(r.tags || []), ...(/^(?:negative|down)$/i.test(r.signal || '') ? ['negative'] : [])],
  })).filter((r) => r.lesson && (r.lesson.howToAvoid || r.lesson.whatWorked || r.lesson.summary)).slice(0, limit);
  const isDown = (r) => (r.tags || []).includes('negative') || /^MISTAKE/i.test(r.title || '');
  const down = rows.filter(isDown);
  const up = rows.filter((r) => !isDown(r));
  const line = (r, key) => `- ${str(r.lesson[key] || r.lesson.summary || r.title).replace(/\s+/g, ' ').replace(/^[#>*\-\s]+/, '').trim().slice(0, 200)}`;
  const out = [...STEERING_HEADER];
  out.push('## Do not repeat', '');
  out.push(...(down.length ? down.map((r) => line(r, 'howToAvoid')) : ['- (none yet)']), '');
  out.push('## Keep doing', '');
  out.push(...(up.length ? up.map((r) => line(r, 'whatWorked')) : ['- (none yet)']), '');
  return out.join('\n');
}

/** Write `.kiro/steering/thumbgate-lessons.md` (project) or the user-level file with `home`. */
function syncSteering({ projectDir = process.cwd(), home = false, limit = 20 } = {}) {
  const { searchLessons } = require('./lesson-search');
  // A shared feedback store holds several projects: export only this project's lessons into its steering file.
  const scope = home ? {} : { projectKey: require('./project-identity').resolveLocalProject(projectDir).projectKey };
  const result = searchLessons('', { limit, ...scope });
  const base = home ? path.join(os.homedir(), '.kiro') : path.join(projectDir, '.kiro');
  const file = path.join(base, 'steering', 'thumbgate-lessons.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buildSteering(result.results || [], { limit }));
  return { file, count: (result.results || []).length };
}

const KIRO_HOOKS = {
  version: 'v1',
  hooks: [
    { name: 'ThumbGate gate check', trigger: 'PreToolUse', action: { type: 'command', command: 'thumbgate kiro-gate', timeout: 20 } },
    { name: 'ThumbGate thumbs capture', trigger: 'PromptSubmit', action: { type: 'command', command: 'thumbgate kiro-capture', timeout: 20 } },
  ],
};

module.exports = { selfProtectReason, isExplicitThumb, hostCounts, recordHostEvent, EXIT_ALLOW, EXIT_BLOCK, KIRO_HOOKS, kiroToolToClaude, runKiroGate, runKiroCapture, buildSteering, syncSteering };
