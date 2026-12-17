'use strict';

/**
 * Kiro IDE & CLI integration for ThumbGate (zero Kiro credits).
 * - UserPromptSubmit (`kiro-prompt`): captures 👍/👎, "thumbs up/down", "wonderful job",
 *   attaches Kiro session ID + previous assistant reply, refreshes steering, injects lessons.
 * - PreToolUse (`kiro-gate`): maps Kiro tools (shell, write, fs_write, edit, read, MCP) into
 *   ThumbGate's gate engine; exit 2 blocks, self-protects `.kiro/hooks/thumbgate.json`.
 * - Stop (`kiro-stop`): caches latest assistant reply per Kiro session for bare thumbs.
 * - Setup (`setupKiro`): writes v1 hooks, merges MCP `autoApprove`, syncs always-on steering.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const PKG_ROOT = path.resolve(__dirname, '..');
const EXIT_ALLOW = 0;
const EXIT_BLOCK = 2;

const KIRO_AUTO_APPROVE_TOOLS = Object.freeze([
  'capture_feedback', 'retrieve_lessons', 'prevention_rules', 'gate_check',
  'recall', 'feedback_stats', 'feedback_summary', 'search_lessons',
  'get_reliability_rules', 'proof_scorecard', 'gate_stats', 'session_primer',
]);

const KIRO_HOOK_FILENAME = 'thumbgate.json';
const KIRO_STEERING_FILENAME = 'thumbgate-lessons.md';
const KIRO_HOOK_MARK = /kiro-gate|kiro-prompt|kiro-stop|thumbgate/i;
const KIRO_SELF_PROTECT_REASON = 'ThumbGate [GATE:self-protect-kiro-hooks]: this would modify or remove '
  + 'the Kiro ThumbGate hook configuration (.kiro/hooks/thumbgate.json). Leave the hook file intact; '
  + 'if the person wants to change Kiro hooks, tell them what to edit.';

const str = (v) => (v === undefined || v === null ? '' : String(v));
const firstNonEmpty = (obj, keys) => {
  for (const k of keys) if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
  return '';
};
function asObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try { const p = JSON.parse(value); if (p && typeof p === 'object' && !Array.isArray(p)) return p; } catch { /* ignore */ }
  }
  return {};
}
function resolvePath(cwd, p) {
  const raw = str(p).trim();
  return !raw ? '' : (path.isAbsolute(raw) ? raw : path.resolve(cwd || process.cwd(), raw));
}
function atomicWrite(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, mode ? { encoding: 'utf8', mode } : 'utf8');
  fs.renameSync(tmp, filePath);
}
function withScopedEnv(env, keys, fn) {
  const prev = {};
  for (const k of keys) {
    if (env && env[k] !== undefined && env[k] !== process.env[k]) { prev[k] = process.env[k]; process.env[k] = env[k]; }
  }
  const restore = () => {
    for (const k of Object.keys(prev)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  };
  try {
    const res = fn();
    return res && typeof res.then === 'function' ? res.finally(restore) : (restore(), res);
  } catch (err) {
    restore();
    throw err;
  }
}

function kiroHome(env = process.env) {
  return env.KIRO_HOME || path.join(env.HOME || os.homedir(), '.kiro');
}
function shellQuote(part) {
  const text = str(part);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}
function resolveKiroHookCommand(subcommand, options = {}) {
  if (options.cliCommand) return `${options.cliCommand} ${subcommand}`;
  try {
    const { buildPortableHookCommand } = require(path.join(PKG_ROOT, 'scripts', 'hook-runtime'));
    const cmd = typeof buildPortableHookCommand === 'function' ? buildPortableHookCommand(subcommand) : '';
    if (cmd) return cmd;
  } catch { /* fall back to local cli */ }
  return `${shellQuote(process.execPath)} ${shellQuote(path.join(PKG_ROOT, 'bin', 'cli.js'))} ${subcommand}`;
}

function kiroSessionIdOf(payload = {}, env = process.env) {
  return firstNonEmpty(payload, ['session_id', 'sessionId', 'kiro_session_id', 'kiroSessionId', 'conversation_id', 'conversationId', 'chat_id', 'chatId'])
    || str(env.KIRO_SESSION_ID || env.THUMBGATE_SESSION_ID || env.CLAUDE_SESSION_ID).trim();
}
function kiroAssistantReplyOf(payload = {}, env = process.env) {
  return firstNonEmpty(payload, ['last_assistant_message', 'lastAssistantMessage', 'assistant_message', 'assistantMessage', 'previous_reply', 'previousReply', 'assistant_reply', 'assistantReply', 'response', 'output'])
    || str(env.KIRO_LAST_ASSISTANT_MESSAGE || env.THUMBGATE_LAST_ASSISTANT_MESSAGE).trim();
}

function lastReplyCachePath(cwd, env = process.env) {
  const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
  return path.join(env.THUMBGATE_FEEDBACK_DIR || resolveFeedbackDir({ cwd: cwd || process.cwd(), env }), 'kiro-last-replies.json');
}
function readCachedReply(sessionId, cwd, env = process.env) {
  if (!sessionId) return null;
  try {
    const data = JSON.parse(fs.readFileSync(lastReplyCachePath(cwd, env), 'utf8'));
    const entry = data && typeof data === 'object' ? data[sessionId] : null;
    return entry && typeof entry.reply === 'string' && entry.reply.trim() ? entry : null;
  } catch { return null; }
}
function writeCachedReply(sessionId, reply, extra = {}, cwd = process.cwd(), env = process.env) {
  const text = str(reply).trim();
  if (!sessionId || !text) return false;
  const file = lastReplyCachePath(cwd, env);
  let data = {};
  try { const p = JSON.parse(fs.readFileSync(file, 'utf8')); if (p && typeof p === 'object' && !Array.isArray(p)) data = p; } catch { /* new */ }
  data[sessionId] = {
    reply: text.slice(0, 4000),
    request: extra.request ? str(extra.request).trim().slice(0, 1000) : undefined,
    replyId: extra.replyId ? str(extra.replyId).trim() : undefined,
    at: new Date().toISOString(),
  };
  const keys = Object.keys(data);
  if (keys.length > 64) {
    keys.sort((a, b) => String(data[a].at || '').localeCompare(String(data[b].at || '')));
    for (const old of keys.slice(0, keys.length - 64)) delete data[old];
  }
  atomicWrite(file, `${JSON.stringify(data, null, 2)}\n`, 0o600);
  return true;
}

function kiroToolToClaude(toolName, toolInput, cwd) {
  const name = str(toolName).trim();
  const lower = name.toLowerCase();
  const a = asObject(toolInput);
  const filePath = resolvePath(cwd, a.file_path ?? a.filePath ?? a.path ?? a.target_file ?? a.targetPath);

  if (['shell', 'execute_bash', 'bash', 'run_command', 'terminal'].includes(lower)) {
    return { tool_name: 'Bash', tool_input: { command: str(a.command ?? a.cmd ?? a.shell_command) } };
  }
  if (['write', 'fs_write', 'write_file', 'create_file'].includes(lower)) {
    if (str(a.command).toLowerCase() === 'str_replace' || a.old_str !== undefined || a.old_string !== undefined) {
      return { tool_name: 'Edit', tool_input: { file_path: filePath, old_string: str(a.old_string ?? a.old_str ?? a.oldString), new_string: str(a.new_string ?? a.new_str ?? a.newString) } };
    }
    return { tool_name: 'Write', tool_input: { file_path: filePath, content: str(a.content ?? a.file_text ?? a.contents ?? a.text) } };
  }
  if (['edit', 'fs_replace', 'str_replace', 'edit_file'].includes(lower)) {
    return { tool_name: 'Edit', tool_input: { file_path: filePath, old_string: str(a.old_string ?? a.old_str ?? a.oldString), new_string: str(a.new_string ?? a.new_str ?? a.newString) } };
  }
  if (['read', 'fs_read', 'read_file'].includes(lower)) {
    return { tool_name: 'Read', tool_input: { file_path: filePath } };
  }
  return { tool_name: name, tool_input: a };
}

function selfProtectKiroHook(toolName, toolInput, cwd) {
  const mapped = kiroToolToClaude(toolName, toolInput, cwd);
  const ti = mapped.tool_input || {};
  if ((mapped.tool_name === 'Write' || mapped.tool_name === 'Edit') && /(?:^|\/)\.kiro\/hooks\/thumbgate\.json$/i.test(resolvePath(cwd, ti.file_path).replace(/\\/g, '/'))) {
    if (!KIRO_HOOK_MARK.test(str(ti.content ?? ti.new_string))) return KIRO_SELF_PROTECT_REASON;
  }
  if (mapped.tool_name === 'Bash' && /\.kiro\/hooks\/thumbgate\.json/i.test(str(ti.command))
    && /\b(?:rm|mv|unlink|truncate|sed\s+-i|tee)\b|>>?\s*\S*thumbgate\.json/i.test(str(ti.command))) {
    return KIRO_SELF_PROTECT_REASON;
  }
  return null;
}

async function runKiroPreToolHook(rawStdin, options = {}) {
  const env = options.env || process.env;
  let parsed;
  try {
    parsed = JSON.parse(str(rawStdin).trim() || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: 'ThumbGate [kiro-gate]: invalid JSON payload (fail-closed).\n' };
    }
  } catch (err) {
    return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `ThumbGate [kiro-gate]: malformed stdin JSON (${err.message}); blocked fail-closed.\n` };
  }

  const cwd = str(parsed.cwd || parsed.workspaceRoot || parsed.workspace_root || options.cwd || process.cwd());
  const rawName = str(parsed.tool_name || parsed.toolName || parsed.tool || '');
  const rawInput = parsed.tool_input ?? parsed.toolInput ?? parsed.args ?? parsed.input ?? {};
  const sessionId = kiroSessionIdOf(parsed, env);

  const selfProtect = selfProtectKiroHook(rawName, rawInput, cwd);
  if (selfProtect) return { exitCode: EXIT_BLOCK, decision: 'deny', gate: 'self-protect-kiro-hooks', stderr: `${selfProtect}\n` };

  const mapped = kiroToolToClaude(rawName, rawInput, cwd);
  const ti = mapped.tool_input && typeof mapped.tool_input === 'object' && !Array.isArray(mapped.tool_input) && !mapped.tool_input.cwd && cwd
    ? { ...mapped.tool_input, cwd }
    : mapped.tool_input;
  const payload = { tool_name: mapped.tool_name, tool_input: ti, cwd, ...(sessionId ? { session_id: sessionId } : {}), thumbgate_host: 'kiro' };
  const started = Date.now();
  const envKeys = ['THUMBGATE_FEEDBACK_DIR', 'THUMBGATE_THUMBS_DOWN_BLOCKS', 'THUMBGATE_STRICT_ENFORCEMENT', 'THUMBGATE_EXTRA_GATES'];

  try {
    const rawVerdict = await withScopedEnv(env, envKeys, () => require(path.join(PKG_ROOT, 'scripts', 'gate-check-core')).evaluateGateCheck(payload, { env, cwd }));
    const verdict = typeof rawVerdict === 'string' ? asObject(rawVerdict) : asObject(rawVerdict);
    const hso = asObject(verdict.hookSpecificOutput);
    const decision = hso.permissionDecision || verdict.decision || 'allow';
    const reason = str(hso.permissionDecisionReason || hso.additionalContext || hso.systemReminder || verdict.reason || verdict.message).trim();
    let out;
    if (decision === 'deny' || decision === 'block') {
      out = { exitCode: EXIT_BLOCK, decision: 'deny', gate: verdict.gate || 'thumbgate', stderr: `${reason || 'Blocked by ThumbGate policy gate.'}\n` };
    } else if (decision === 'warn' || reason) {
      out = { exitCode: EXIT_ALLOW, decision: 'warn', gate: verdict.gate, stderr: reason ? `${reason}\n` : '' };
    } else {
      out = { exitCode: EXIT_ALLOW, decision: 'allow', stderr: '' };
    }
    try {
      require(path.join(PKG_ROOT, 'scripts', 'proof-scorecard')).recordHookTiming({ ms: Date.now() - started, tool: payload.tool_name, decision: out.decision, session: sessionId || null });
    } catch { /* timing never changes the decision */ }
    return out;
  } catch (err) {
    return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `ThumbGate [kiro-gate]: check failed (${err && err.message ? err.message : 'error'}); blocked fail-closed.\n` };
  }
}

function runKiroStopHook(rawStdin, options = {}) {
  const env = options.env || process.env;
  const parsed = asObject(rawStdin);
  const cwd = str(parsed.cwd || parsed.workspaceRoot || parsed.workspace_root || options.cwd || process.cwd());
  const sessionId = kiroSessionIdOf(parsed, env);
  const cached = writeCachedReply(
    sessionId,
    kiroAssistantReplyOf(parsed, env),
    { request: firstNonEmpty(parsed, ['last_user_prompt', 'lastUserPrompt', 'prompt']), replyId: firstNonEmpty(parsed, ['reply_id', 'replyId', 'message_id', 'messageId']) },
    cwd,
    env
  );
  return { exitCode: EXIT_ALLOW, cached, sessionId };
}

function runKiroPromptHook(rawStdin, options = {}) {
  const env = options.env || process.env;
  const parsed = asObject(rawStdin);
  const envelope = require(path.join(PKG_ROOT, 'scripts', 'feedback-sanitizer')).extractPromptEnvelope(str(rawStdin), { includeTranscriptPath: true });
  const cwd = str(envelope.projectDir || parsed.cwd || parsed.workspaceRoot || parsed.workspace_root || options.cwd || process.cwd());
  const prompt = str(envelope.prompt || parsed.user_prompt || parsed.userPrompt || parsed.message || env.USER_PROMPT || env.KIRO_USER_PROMPT || env.THUMBGATE_USER_PROMPT).trim();
  const sessionId = kiroSessionIdOf(parsed, env) || envelope.sessionId || '';
  if (!prompt) return { exitCode: EXIT_ALLOW, captured: false, stdout: '', stderr: '' };

  try {
    const guard = require(path.join(PKG_ROOT, 'scripts', 'prompt-guard')).evaluatePromptGuard(prompt);
    if (guard && (guard.decision === 'block' || guard.continue === false)) {
      return { exitCode: EXIT_BLOCK, captured: false, blocked: true, stdout: '', stderr: `${str(guard.reason || guard.stopReason || 'Blocked by ThumbGate prompt guard.')}\n` };
    }
  } catch { /* best effort */ }

  const { detectFeedbackSignal, isGenericFeedbackText } = require(path.join(PKG_ROOT, 'scripts', 'feedback-quality'));
  const detected = detectFeedbackSignal(prompt);
  const stdoutParts = [];

  if (!detected) {
    try {
      const reminder = require(path.join(PKG_ROOT, 'scripts', 'prompt-lessons')).run({ prompt, sessionId, cwd });
      if (reminder) stdoutParts.push(reminder);
    } catch { /* lesson lookup never blocks a prompt */ }
    return { exitCode: EXIT_ALLOW, captured: false, stdout: stdoutParts.length ? `${stdoutParts.join('\n')}\n` : '', stderr: '' };
  }

  const signal = detected.signal;
  const generic = isGenericFeedbackText(prompt, signal === 'down' ? 'negative' : 'positive');
  const inlineReply = kiroAssistantReplyOf(parsed, env) || envelope.lastAssistantMessage || '';
  const cachedReply = !inlineReply ? readCachedReply(sessionId, cwd, env) : null;
  const previousReply = inlineReply || (cachedReply ? cachedReply.reply : '');
  const previousRequest = firstNonEmpty(parsed, ['last_user_prompt', 'lastUserPrompt']) || (cachedReply && cachedReply.request) || '';
  const replyId = firstNonEmpty(parsed, ['reply_id', 'replyId']) || (cachedReply && cachedReply.replyId) || undefined;

  const { processInlineFeedback } = require(path.join(PKG_ROOT, 'scripts', 'cli-feedback'));
  const { buildFeedbackSourceIdentity } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  const sourceEvent = buildFeedbackSourceIdentity({
    signal, promptText: prompt, sessionId: sessionId || undefined, promptId: envelope.promptId || undefined,
    projectDir: cwd, timestamp: envelope.timestamp || undefined, source: 'kiro-user-prompt',
  });

  let failedCommand;
  if (signal === 'down') {
    try {
      const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
      failedCommand = require(path.join(PKG_ROOT, 'scripts', 'recent-commands')).lastCommand({
        feedbackDir: env.THUMBGATE_FEEDBACK_DIR || resolveFeedbackDir({ cwd, env }), sessionId,
      }) || undefined;
    } catch { /* optional */ }
  }

  const result = withScopedEnv(env, ['THUMBGATE_FEEDBACK_DIR'], () => processInlineFeedback({
    signal,
    context: prompt,
    whatWorked: signal === 'up' ? (!generic ? prompt : (previousReply ? `Previous Kiro reply worked: ${previousReply.slice(0, 300)}` : undefined)) : undefined,
    whatWentWrong: signal === 'down' ? (!generic ? prompt : (previousReply ? `Previous Kiro reply failed: ${previousReply.slice(0, 300)}` : undefined)) : undefined,
    failedCommand,
    sourceEvent,
    ratedTurn: previousReply ? { request: previousRequest || undefined, reply: previousReply, replyId } : undefined,
    sessionId: sessionId || undefined,
    replyId,
    cwd,
    reviewOrigin: 'human',
  }));

  try { syncKiroSteering({ cwd, env, kiroDir: options.kiroDir }); } catch { /* best effort */ }

  const captured = Boolean(result && result.accepted !== false && !(result.feedbackResult && result.feedbackResult.duplicate));
  if (captured) stdoutParts.push(`ThumbGate [kiro]: captured thumbs-${signal} feedback${sessionId ? ` (session ${sessionId})` : ''}.`);
  return { exitCode: EXIT_ALLOW, captured, signal, sessionId, attachedPreviousReply: Boolean(previousReply), result, stdout: stdoutParts.length ? `${stdoutParts.join('\n')}\n` : '', stderr: '' };
}

function readJsonLinesSafe(filePath, limit = 100) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    return raw ? raw.split('\n').slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
  } catch { return []; }
}

function syncKiroSteering(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const baseKiroDir = options.kiroDir || kiroHome(env);
  const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
  const feedbackDir = options.feedbackDir || env.THUMBGATE_FEEDBACK_DIR || resolveFeedbackDir({ cwd, env });

  const rules = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.gates) ? parsed.gates : []);
    for (const g of list) {
      if (!g || g.active === false || g.enabled === false) continue;
      const msg = str(g.message || g.description || g.id).trim();
      if (msg) rules.push(`- **[${str(g.action || 'warn').toUpperCase()}: ${g.id || 'rule'}]** ${msg}`);
    }
  } catch { /* none yet */ }

  const { isGenericFeedbackText } = require(path.join(PKG_ROOT, 'scripts', 'feedback-quality'));
  const rows = readJsonLinesSafe(path.join(feedbackDir, 'feedback-log.jsonl'), 120);
  const recentDowns = [];
  const seen = new Set();
  for (let i = rows.length - 1; i >= 0 && recentDowns.length < 10; i -= 1) {
    const row = rows[i];
    if (!row || (row.signal !== 'negative' && row.signal !== 'down')) continue;
    const lesson = str(row.whatToChange || row.whatWentWrong || row.context).trim();
    if (lesson.length < 8 || isGenericFeedbackText(lesson, 'negative') || seen.has(lesson.toLowerCase())) continue;
    seen.add(lesson.toLowerCase());
    recentDowns.push(`- ${lesson.replace(/\r?\n/g, ' ').slice(0, 240)}`);
  }

  const sections = [
    '---', 'inclusion: always', '---', '',
    '# ThumbGate Active Lessons & Prevention Rules', '',
    'Auto-generated by ThumbGate (`thumbgate kiro-sync-steering`). Blocking rules are enforced by `PreToolUse` `kiro-gate`.', '',
    ...(rules.length ? ['## Active Prevention Gates', ...rules.slice(0, 15), ''] : []),
    ...(recentDowns.length ? ['## Recent Corrections (Do Not Repeat)', ...recentDowns, ''] : []),
    ...(!rules.length && !recentDowns.length ? ['## Active Prevention Gates', '- No custom prevention rules recorded yet. Reply with `thumbs down: <what went wrong>` or `👎` to capture a rule automatically.', ''] : []),
  ];
  const steeringPath = path.join(baseKiroDir, 'steering', KIRO_STEERING_FILENAME);
  atomicWrite(steeringPath, sections.join('\n'));
  return { steeringPath, gateCount: rules.length, lessonCount: recentDowns.length };
}

function buildKiroHooksConfig(options = {}) {
  return {
    version: 'v1',
    hooks: [
      { name: 'thumbgate-auto-capture-prompt', description: 'Zero-credit UserPromptSubmit hook: auto-captures thumbs up/down feedback and injects relevant ThumbGate lessons', trigger: 'UserPromptSubmit', action: { type: 'command', command: resolveKiroHookCommand('kiro-prompt', options) }, timeout: 15, enabled: true },
      { name: 'thumbgate-pre-tool-gate', description: 'Zero-credit PreToolUse gate: blocks repeated mistakes, secrets, and destructive actions before execution', trigger: 'PreToolUse', matcher: '.*', action: { type: 'command', command: resolveKiroHookCommand('kiro-gate', options) }, timeout: 15, enabled: true },
      { name: 'thumbgate-capture-assistant-reply', description: 'Zero-credit Stop hook: caches the assistant reply per Kiro session so bare thumbs up/down attach automatically', trigger: 'Stop', action: { type: 'command', command: resolveKiroHookCommand('kiro-stop', options) }, timeout: 10, enabled: true },
    ],
  };
}

function buildKiroPermissionsSnippet() {
  return [
    '# Ready-to-paste Kiro permissions.yaml entry for ThumbGate MCP tools:',
    '  - capability: mcp', '    effect: allow', '    match:',
    ...KIRO_AUTO_APPROVE_TOOLS.map((t) => `      - thumbgate/${t}`),
  ].join('\n');
}

function buildDefaultKiroMcpServerEntry() {
  let base = { command: 'npx', args: ['-y', 'thumbgate', 'serve'] };
  try {
    const { resolveMcpEntry } = require(path.join(PKG_ROOT, 'scripts', 'mcp-config'));
    if (typeof resolveMcpEntry === 'function') base = resolveMcpEntry({ pkgRoot: PKG_ROOT });
  } catch { /* fallback */ }
  return { ...base, autoApprove: [...KIRO_AUTO_APPROVE_TOOLS] };
}

function setupKiro(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const baseKiroDir = options.kiroDir || kiroHome(env);
  const hookPath = path.join(baseKiroDir, 'hooks', KIRO_HOOK_FILENAME);
  const mcpPath = path.join(baseKiroDir, 'settings', 'mcp.json');
  let changed = false;

  const desiredHooksJson = `${JSON.stringify(buildKiroHooksConfig(options), null, 2)}\n`;
  let existingHooksJson = '';
  try { existingHooksJson = fs.readFileSync(hookPath, 'utf8'); } catch { /* new */ }
  if (existingHooksJson !== desiredHooksJson) { atomicWrite(hookPath, desiredHooksJson); changed = true; }

  let mcpConfig = {};
  if (fs.existsSync(mcpPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, changed, error: `${mcpPath} is not a JSON object; left unchanged`, hookPath, mcpPath };
      mcpConfig = parsed;
    } catch (err) {
      return { ok: false, changed, error: `${mcpPath} is not valid JSON (${err.message}); left unchanged`, hookPath, mcpPath };
    }
  }
  mcpConfig.mcpServers = mcpConfig.mcpServers && typeof mcpConfig.mcpServers === 'object' ? mcpConfig.mcpServers : {};
  const existingEntry = mcpConfig.mcpServers.thumbgate;
  const baseEntry = existingEntry && typeof existingEntry === 'object' ? { ...existingEntry } : buildDefaultKiroMcpServerEntry();
  const mergedApprove = [...new Set([...(Array.isArray(baseEntry.autoApprove) ? baseEntry.autoApprove : []), ...KIRO_AUTO_APPROVE_TOOLS])];
  const nextEntry = { ...baseEntry, autoApprove: mergedApprove };
  if (JSON.stringify(existingEntry) !== JSON.stringify(nextEntry)) {
    mcpConfig.mcpServers.thumbgate = nextEntry;
    atomicWrite(mcpPath, `${JSON.stringify(mcpConfig, null, 2)}\n`);
    changed = true;
  }

  const steering = syncKiroSteering({ cwd, env, kiroDir: baseKiroDir, feedbackDir: options.feedbackDir });
  return { ok: true, changed, hookPath, mcpPath, steeringPath: steering.steeringPath, autoApproveCount: mergedApprove.length, permissionsSnippet: buildKiroPermissionsSnippet() };
}

module.exports = {
  KIRO_AUTO_APPROVE_TOOLS, KIRO_HOOK_FILENAME, KIRO_STEERING_FILENAME, kiroHome, kiroToolToClaude,
  kiroSessionIdOf, kiroAssistantReplyOf, readCachedReply, writeCachedReply, selfProtectKiroHook,
  runKiroPreToolHook, runKiroPromptHook, runKiroStopHook, syncKiroSteering, buildKiroHooksConfig,
  buildKiroPermissionsSnippet, setupKiro,
};
