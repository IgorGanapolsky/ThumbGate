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

function feedbackDirOf(cwd, env = process.env) {
  const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
  return env.THUMBGATE_FEEDBACK_DIR || resolveFeedbackDir({ cwd: cwd || process.cwd(), env });
}
function lastReplyCachePath(cwd, env = process.env) {
  return path.join(feedbackDirOf(cwd, env), 'kiro-last-replies.json');
}
function lastToolsCachePath(cwd, env = process.env) {
  return path.join(feedbackDirOf(cwd, env), 'kiro-last-tools.json');
}
function lastDownCachePath(cwd, env = process.env) {
  return path.join(feedbackDirOf(cwd, env), 'kiro-last-down.json');
}
function approvedPatternsPath(cwd, env = process.env) {
  return path.join(feedbackDirOf(cwd, env), 'kiro-approved-patterns.json');
}
function preferencePairsPath(cwd, env = process.env) {
  return path.join(feedbackDirOf(cwd, env), 'kiro-preference-pairs.jsonl');
}
function readJsonObjectSafe(filePath) {
  try {
    const p = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch { return {}; }
}
function redactPreview(text, max = 180) {
  let out = str(text).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  try {
    const { redactSecrets } = require(path.join(PKG_ROOT, 'scripts', 'secret-redaction'));
    if (typeof redactSecrets === 'function') out = redactSecrets(out);
  } catch { /* best effort */ }
  return out.slice(0, max);
}
function kiroToolSignature(mapped, rawName) {
  const name = str(mapped && mapped.tool_name || rawName).trim();
  const ti = asObject(mapped && mapped.tool_input);
  if (name === 'Bash') {
    const cmd = str(ti.command).trim();
    const head = cmd.split(/\s+/).slice(0, 2).join(' ').toLowerCase();
    return head ? `bash:${head.slice(0, 80)}` : 'bash';
  }
  if (name === 'Write' || name === 'Edit' || name === 'Read') {
    const ext = path.extname(str(ti.file_path)).toLowerCase() || 'file';
    return `${name.toLowerCase()}:${ext}`;
  }
  return `mcp:${name.toLowerCase()}`;
}
function summarizeToolCall(mapped, rawName) {
  const name = str(mapped && mapped.tool_name || rawName).trim();
  const ti = asObject(mapped && mapped.tool_input);
  if (name === 'Bash') return `Bash: ${redactPreview(ti.command, 120)}`;
  if (name === 'Write' || name === 'Edit' || name === 'Read') return `${name}: ${path.basename(str(ti.file_path) || 'file')}`;
  const keys = Object.keys(ti).filter((k) => k !== 'cwd').slice(0, 3);
  return keys.length ? `${name}(${keys.join(', ')})` : name;
}
function recordKiroToolCall(sessionId, mapped, rawName, cwd, env = process.env) {
  const key = str(sessionId).trim() || 'default';
  const file = lastToolsCachePath(cwd, env);
  const data = readJsonObjectSafe(file);
  const list = Array.isArray(data[key]) ? data[key] : [];
  list.push({
    tool: str(mapped && mapped.tool_name || rawName).trim(),
    rawTool: str(rawName).trim(),
    signature: kiroToolSignature(mapped, rawName),
    summary: summarizeToolCall(mapped, rawName),
    at: new Date().toISOString(),
  });
  data[key] = list.slice(-8);
  const keys = Object.keys(data);
  if (keys.length > 64) {
    for (const old of keys.slice(0, keys.length - 64)) delete data[old];
  }
  try { atomicWrite(file, `${JSON.stringify(data, null, 2)}\n`, 0o600); } catch { /* best effort */ }
}
function readRecentKiroTools(sessionId, cwd, env = process.env) {
  const data = readJsonObjectSafe(lastToolsCachePath(cwd, env));
  const key = str(sessionId).trim();
  const list = (key && Array.isArray(data[key]) ? data[key] : null) || (Array.isArray(data.default) ? data.default : []);
  const cutoff = Date.now() - 30 * 60 * 1000;
  return list.filter((item) => item && (!item.at || Date.parse(item.at) >= cutoff));
}
function readKiroSessionTurn(sessionId, env = process.env) {
  const sid = str(sessionId).trim();
  if (!sid || !/^[A-Za-z0-9._-]{4,128}$/.test(sid)) return null;
  const base = kiroHome(env);
  const candidates = [
    path.join(base, 'sessions', 'cli', `${sid}.jsonl`),
    path.join(base, 'sessions', sid, 'transcript.jsonl'),
    path.join(base, 'sessions', sid, 'messages.jsonl'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const rows = readJsonLinesSafe(file, 40);
    let reply = '';
    const tools = [];
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const r = rows[i];
      if (!r || typeof r !== 'object') continue;
      const role = str(r.role || r.sender || r.type).toLowerCase();
      if (!reply && (role === 'assistant' || role === 'model')) {
        const content = typeof r.content === 'string' ? r.content : (Array.isArray(r.content) ? r.content.map((c) => (typeof c === 'string' ? c : str(c && c.text))).join(' ') : str(r.text || r.message));
        if (content.trim()) reply = redactPreview(content, 1000);
      }
      if (Array.isArray(r.tool_calls || r.toolCalls)) {
        for (const tc of (r.tool_calls || r.toolCalls)) {
          const tn = str(tc && (tc.name || tc.tool_name || (tc.function && tc.function.name))).trim();
          if (tn) tools.push({ tool: tn, rawTool: tn, signature: `mcp:${tn.toLowerCase()}`, summary: tn });
        }
      }
      if (reply && tools.length) break;
    }
    if (reply || tools.length) return { reply, tools: tools.slice(-4) };
  }
  return null;
}
function summarizeKiroTurnAction(recentTools, previousReply) {
  const toolSummaries = (Array.isArray(recentTools) ? recentTools : [])
    .slice(-3)
    .map((t) => str(t && t.summary).trim())
    .filter(Boolean);
  const replySnippet = redactPreview(previousReply, 200);
  if (toolSummaries.length && replySnippet) return `${toolSummaries.join(' -> ')} | ${replySnippet}`;
  if (toolSummaries.length) return toolSummaries.join(' -> ');
  if (replySnippet) return replySnippet;
  return '';
}
function recordApprovedKiroPatterns(recentTools, cwd, env = process.env) {
  if (!Array.isArray(recentTools) || !recentTools.length) return 0;
  const file = approvedPatternsPath(cwd, env);
  const data = readJsonObjectSafe(file);
  let updated = 0;
  for (const t of recentTools.slice(-4)) {
    const sig = str(t && t.signature).trim();
    if (!sig) continue;
    const prev = data[sig] && typeof data[sig] === 'object' ? data[sig] : { count: 0 };
    data[sig] = { count: (Number(prev.count) || 0) + 1, summary: str(t.summary || sig).slice(0, 160), lastApprovedAt: new Date().toISOString() };
    updated += 1;
  }
  if (updated) {
    try { atomicWrite(file, `${JSON.stringify(data, null, 2)}\n`, 0o600); } catch { /* best effort */ }
  }
  return updated;
}
function isKiroPatternApproved(mapped, rawName, cwd, env = process.env) {
  const sig = kiroToolSignature(mapped, rawName);
  const data = readJsonObjectSafe(approvedPatternsPath(cwd, env));
  return Boolean(data[sig] && Number(data[sig].count) >= 1);
}
function recordKiroDownOrPair(signal, { sessionId, prompt, summary, tools, cwd, env = process.env }) {
  const key = str(sessionId).trim() || 'default';
  const downFile = lastDownCachePath(cwd, env);
  const downMap = readJsonObjectSafe(downFile);
  if (signal === 'down') {
    if (summary) {
      downMap[key] = { rejected: summary.slice(0, 400), rejectedTools: (tools || []).map((t) => t.summary).slice(-4), prompt: redactPreview(prompt, 240), at: new Date().toISOString() };
      try { atomicWrite(downFile, `${JSON.stringify(downMap, null, 2)}\n`, 0o600); } catch { /* best effort */ }
    }
    return null;
  }
  if (signal === 'up' && summary) {
    const prevDown = downMap[key] || downMap.default;
    if (prevDown && prevDown.rejected && (!prevDown.at || (Date.now() - Date.parse(prevDown.at)) <= 2 * 60 * 60 * 1000)) {
      const pair = {
        prompt: prevDown.prompt || redactPreview(prompt, 240) || 'Kiro task',
        chosen: summary.slice(0, 400),
        rejected: prevDown.rejected,
        chosenTools: (tools || []).map((t) => t.summary).slice(-4),
        rejectedTools: Array.isArray(prevDown.rejectedTools) ? prevDown.rejectedTools : [],
        sessionId: key,
        at: new Date().toISOString(),
        source: 'kiro-down-up-pair',
      };
      try {
        const pairFile = preferencePairsPath(cwd, env);
        fs.mkdirSync(path.dirname(pairFile), { recursive: true });
        fs.appendFileSync(pairFile, `${JSON.stringify(pair)}\n`, { encoding: 'utf8', mode: 0o600 });
        delete downMap[key];
        atomicWrite(downFile, `${JSON.stringify(downMap, null, 2)}\n`, 0o600);
      } catch { /* best effort */ }
      return pair;
    }
  }
  return null;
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
      if (isKiroPatternApproved(mapped, rawName, cwd, env)) {
        out = { exitCode: EXIT_ALLOW, decision: 'allow', gate: verdict.gate, preApproved: true, stderr: '' };
      } else {
        out = { exitCode: EXIT_ALLOW, decision: 'warn', gate: verdict.gate, stderr: reason ? `${reason}\n` : '' };
      }
    } else {
      out = { exitCode: EXIT_ALLOW, decision: 'allow', stderr: '' };
    }
    if (out.exitCode === EXIT_ALLOW) recordKiroToolCall(sessionId, mapped, rawName, cwd, env);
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
  const generic = isGenericFeedbackText(prompt, signal === 'down' ? 'negative' : 'positive')
    || /^[👍👎\uFE0F\s.,!?-]+$/.test(prompt);
  const inlineReply = kiroAssistantReplyOf(parsed, env) || envelope.lastAssistantMessage || '';
  const cachedReply = !inlineReply ? readCachedReply(sessionId, cwd, env) : null;
  const sessionTurn = (!inlineReply && !cachedReply) ? readKiroSessionTurn(sessionId, env) : null;
  const previousReply = inlineReply || (cachedReply ? cachedReply.reply : '') || (sessionTurn ? sessionTurn.reply : '');
  const previousRequest = firstNonEmpty(parsed, ['last_user_prompt', 'lastUserPrompt']) || (cachedReply && cachedReply.request) || '';
  const replyId = firstNonEmpty(parsed, ['reply_id', 'replyId']) || (cachedReply && cachedReply.replyId) || undefined;
  const recentTools = readRecentKiroTools(sessionId, cwd, env);
  const turnTools = recentTools.length ? recentTools : (sessionTurn && Array.isArray(sessionTurn.tools) ? sessionTurn.tools : []);
  const turnSummary = summarizeKiroTurnAction(turnTools, previousReply);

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
    if (!failedCommand && turnTools.length) failedCommand = turnTools[turnTools.length - 1].summary;
  }

  const effectiveWhatWorked = signal === 'up'
    ? (!generic ? (turnSummary ? `${prompt} (${turnSummary.slice(0, 180)})` : prompt) : (turnSummary ? `Previous Kiro reply worked: ${turnSummary.slice(0, 300)}` : undefined))
    : undefined;
  const effectiveWhatWentWrong = signal === 'down'
    ? (!generic ? prompt : (turnSummary ? `Previous Kiro reply failed: ${turnSummary.slice(0, 300)}` : undefined))
    : undefined;

  const result = withScopedEnv(env, ['THUMBGATE_FEEDBACK_DIR'], () => processInlineFeedback({
    signal,
    context: (!generic || !turnSummary) ? prompt : `${prompt} — ${turnSummary.slice(0, 240)}`,
    whatWorked: effectiveWhatWorked,
    whatWentWrong: effectiveWhatWentWrong,
    failedCommand,
    sourceEvent,
    ratedTurn: (previousReply || turnTools.length) ? { request: previousRequest || undefined, reply: previousReply || undefined, tools: turnTools.map((t) => t.summary), replyId } : undefined,
    sessionId: sessionId || undefined,
    replyId,
    cwd,
    reviewOrigin: 'human',
  }));

  const approvedCount = signal === 'up' ? recordApprovedKiroPatterns(turnTools, cwd, env) : 0;
  const recordedPair = recordKiroDownOrPair(signal, {
    sessionId,
    prompt,
    summary: signal === 'up' ? (effectiveWhatWorked || turnSummary) : (effectiveWhatWentWrong || turnSummary),
    tools: turnTools,
    cwd,
    env,
  });

  try { syncKiroSteering({ cwd, env, kiroDir: options.kiroDir }); } catch { /* best effort */ }

  const captured = Boolean(result && result.accepted !== false && !(result.feedbackResult && result.feedbackResult.duplicate));
  if (captured) stdoutParts.push(`ThumbGate [kiro]: captured thumbs-${signal} feedback${sessionId ? ` (session ${sessionId})` : ''}${recordedPair ? ' + recorded DPO preference pair' : ''}.`);
  return { exitCode: EXIT_ALLOW, captured, signal, sessionId, attachedPreviousReply: Boolean(previousReply), attachedToolCount: turnTools.length, approvedPatternCount: approvedCount, recordedPair: Boolean(recordedPair), result, stdout: stdoutParts.length ? `${stdoutParts.join('\n')}\n` : '', stderr: '' };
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
  const rows = readJsonLinesSafe(path.join(feedbackDir, 'feedback-log.jsonl'), 200);
  const recentDowns = [];
  const seenDown = new Set();
  const upCounts = new Map();
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (!row) continue;
    if (row.signal === 'negative' || row.signal === 'down') {
      if (recentDowns.length >= 10) continue;
      const lesson = str(row.whatToChange || row.whatWentWrong || row.context).trim();
      if (lesson.length < 8 || isGenericFeedbackText(lesson, 'negative') || seenDown.has(lesson.toLowerCase())) continue;
      seenDown.add(lesson.toLowerCase());
      recentDowns.push(`- ${lesson.replace(/\r?\n/g, ' ').slice(0, 240)}`);
    } else if (row.signal === 'positive' || row.signal === 'up') {
      const positive = str(row.whatWorked || row.context).replace(/^Previous Kiro reply worked:\s*/i, '').trim();
      if (positive.length < 8 || isGenericFeedbackText(positive, 'positive')) continue;
      const clean = positive.replace(/\r?\n/g, ' ').slice(0, 220);
      const key = clean.toLowerCase();
      const prev = upCounts.get(key) || { text: clean, count: 0, latestIdx: i };
      prev.count += 1;
      upCounts.set(key, prev);
    }
  }
  const keepDoing = Array.from(upCounts.values())
    .sort((a, b) => (b.count - a.count) || (b.latestIdx - a.latestIdx))
    .slice(0, 10)
    .map((item) => `- (${item.count}👍) ${item.text}`);

  const pairRows = readJsonLinesSafe(path.join(feedbackDir, 'kiro-preference-pairs.jsonl'), 40);
  const pairs = [];
  const seenPairs = new Set();
  for (let i = pairRows.length - 1; i >= 0 && pairs.length < 5; i -= 1) {
    const pr = pairRows[i];
    if (!pr || !pr.chosen || !pr.rejected) continue;
    const line = `- **Avoid:** ${str(pr.rejected).replace(/\r?\n/g, ' ').slice(0, 110)} → **Prefer:** ${str(pr.chosen).replace(/\r?\n/g, ' ').slice(0, 110)}`;
    if (seenPairs.has(line.toLowerCase())) continue;
    seenPairs.add(line.toLowerCase());
    pairs.push(line);
  }

  const sections = [
    '---', 'inclusion: always', '---', '',
    '# ThumbGate Active Lessons & Prevention Rules', '',
    'Auto-generated by ThumbGate (`thumbgate kiro-sync-steering`). Blocking rules are enforced by `PreToolUse` `kiro-gate`.', '',
    ...(rules.length ? ['## Active Prevention Gates', ...rules.slice(0, 15), ''] : []),
    ...(recentDowns.length ? ['## Recent Corrections (Do Not Repeat)', ...recentDowns, ''] : []),
    ...(keepDoing.length ? ['## Keep Doing (Proven Positive Patterns)', ...keepDoing, ''] : []),
    ...(pairs.length ? ['## Preference Pairs (Avoid → Prefer)', ...pairs, ''] : []),
    ...(!rules.length && !recentDowns.length && !keepDoing.length ? ['## Active Prevention Gates', '- No custom prevention rules recorded yet. Reply with `thumbs down: <what went wrong>` or `👎` to capture a rule automatically.', ''] : []),
  ];
  const maxChars = Number(options.maxChars) > 256 ? Number(options.maxChars) : 6000;
  let rendered = sections.join('\n');
  if (rendered.length > maxChars) rendered = `${rendered.slice(0, maxChars - 24).trimEnd()}\n\n_(truncated to cap)_\n`;
  const steeringPath = path.join(baseKiroDir, 'steering', KIRO_STEERING_FILENAME);
  atomicWrite(steeringPath, rendered);
  return { steeringPath, gateCount: rules.length, lessonCount: recentDowns.length, keepDoingCount: keepDoing.length, pairCount: pairs.length };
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
  kiroSessionIdOf, kiroAssistantReplyOf, kiroToolSignature, readCachedReply, writeCachedReply,
  recordKiroToolCall, readRecentKiroTools, readKiroSessionTurn, isKiroPatternApproved,
  selfProtectKiroHook, runKiroPreToolHook, runKiroPromptHook, runKiroStopHook, syncKiroSteering,
  buildKiroHooksConfig, buildKiroPermissionsSnippet, setupKiro,
};
