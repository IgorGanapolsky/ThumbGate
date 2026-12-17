'use strict';
// Kiro IDE & CLI integration for ThumbGate (zero Kiro credits):
// kiro-prompt (UserPromptSubmit), kiro-gate (PreToolUse fail-closed), kiro-stop (Stop), setupKiro.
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
const KIRO_SELF_PROTECT_REASON = 'ThumbGate [GATE:self-protect-kiro-hooks]: modifying or removing .kiro/hooks/thumbgate.json is blocked; tell the person what to edit.';
const BARE_THUMB_RE = /^[👍👎\uFE0F\s.,!?-]+$/;

const str = (v) => (v === undefined || v === null ? '' : String(v));
const firstNonEmpty = (o, keys) => { for (const k of keys) if (typeof o[k] === 'string' && o[k].trim()) return o[k].trim(); return ''; };
const asObject = (v) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const p = JSON.parse(v); if (p && typeof p === 'object' && !Array.isArray(p)) return p; } catch {} }
  return {};
};
const resolvePath = (cwd, p) => { const r = str(p).trim(); return !r ? '' : (path.isAbsolute(r) ? r : path.resolve(cwd || process.cwd(), r)); };
const atomicWrite = (f, c, mode) => { fs.mkdirSync(path.dirname(f), { recursive: true }); const t = `${f}.${process.pid}.tmp`; fs.writeFileSync(t, c, mode ? { encoding: 'utf8', mode } : 'utf8'); fs.renameSync(t, f); };
const readJsonObj = (f) => { try { const p = JSON.parse(fs.readFileSync(f, 'utf8')); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch { return {}; } };
const readJsonl = (f, limit = 150) => { try { const r = fs.readFileSync(f, 'utf8').trim(); return r ? r.split('\n').slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []; } catch { return []; } };
function withScopedEnv(env, keys, fn) {
  const prev = {};
  for (const k of keys) if (env && env[k] !== undefined && env[k] !== process.env[k]) { prev[k] = process.env[k]; process.env[k] = env[k]; }
  const restore = () => { for (const k of Object.keys(prev)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; } };
  try { const r = fn(); return r && typeof r.then === 'function' ? r.finally(restore) : (restore(), r); } catch (e) { restore(); throw e; }
}

const kiroHome = (env = process.env) => env.KIRO_HOME || path.join(env.HOME || os.homedir(), '.kiro');
const shellQuote = (p) => { const t = str(p); return /^[A-Za-z0-9_@%+=:,./-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`; };
function resolveKiroHookCommand(sub, opts = {}) {
  if (opts.cliCommand) return `${opts.cliCommand} ${sub}`;
  try { const { buildPortableHookCommand } = require(path.join(PKG_ROOT, 'scripts', 'hook-runtime')); const c = typeof buildPortableHookCommand === 'function' ? buildPortableHookCommand(sub) : ''; if (c) return c; } catch {}
  return `${shellQuote(process.execPath)} ${shellQuote(path.join(PKG_ROOT, 'bin', 'cli.js'))} ${sub}`;
}

const kiroSessionIdOf = (p = {}, env = process.env) => firstNonEmpty(p, ['session_id', 'sessionId', 'kiro_session_id', 'kiroSessionId', 'conversation_id', 'conversationId', 'chat_id', 'chatId']) || str(env.KIRO_SESSION_ID || env.THUMBGATE_SESSION_ID || env.CLAUDE_SESSION_ID).trim();
const kiroAssistantReplyOf = (p = {}, env = process.env) => firstNonEmpty(p, ['last_assistant_message', 'lastAssistantMessage', 'assistant_message', 'assistantMessage', 'previous_reply', 'previousReply', 'assistant_reply', 'assistantReply', 'response', 'output']) || str(env.KIRO_LAST_ASSISTANT_MESSAGE || env.THUMBGATE_LAST_ASSISTANT_MESSAGE).trim();
const feedbackDirOf = (cwd, env = process.env) => env.THUMBGATE_FEEDBACK_DIR || require(path.join(PKG_ROOT, 'scripts', 'feedback-paths')).resolveFeedbackDir({ cwd: cwd || process.cwd(), env });
const fbFile = (name, cwd, env) => path.join(feedbackDirOf(cwd, env), name);

function redactPreview(text, max = 180) {
  let out = str(text).replace(/\s+/g, ' ').trim();
  try { const { redactSecrets } = require(path.join(PKG_ROOT, 'scripts', 'secret-redaction')); if (typeof redactSecrets === 'function') out = redactSecrets(out); } catch {}
  return out.slice(0, max);
}
function kiroToolSignature(mapped, rawName) {
  const n = str(mapped && mapped.tool_name || rawName).trim(), ti = asObject(mapped && mapped.tool_input);
  if (n === 'Bash') { const h = str(ti.command).trim().split(/\s+/).slice(0, 2).join(' ').toLowerCase(); return h ? `bash:${h.slice(0, 80)}` : 'bash'; }
  if (n === 'Write' || n === 'Edit' || n === 'Read') return `${n.toLowerCase()}:${path.extname(str(ti.file_path)).toLowerCase() || 'file'}`;
  return `mcp:${n.toLowerCase()}`;
}
function summarizeToolCall(mapped, rawName) {
  const n = str(mapped && mapped.tool_name || rawName).trim(), ti = asObject(mapped && mapped.tool_input);
  if (n === 'Bash') return `Bash: ${redactPreview(ti.command, 120)}`;
  if (n === 'Write' || n === 'Edit' || n === 'Read') return `${n}: ${path.basename(str(ti.file_path) || 'file')}`;
  const ks = Object.keys(ti).filter((k) => k !== 'cwd').slice(0, 3);
  return ks.length ? `${n}(${ks.join(', ')})` : n;
}
function recordKiroToolCall(sid, mapped, rawName, cwd, env = process.env) {
  const key = str(sid).trim() || 'default', f = fbFile('kiro-last-tools.json', cwd, env), d = readJsonObj(f);
  const list = Array.isArray(d[key]) ? d[key] : [];
  list.push({ tool: str(mapped && mapped.tool_name || rawName).trim(), rawTool: str(rawName).trim(), signature: kiroToolSignature(mapped, rawName), summary: summarizeToolCall(mapped, rawName), at: new Date().toISOString() });
  d[key] = list.slice(-8);
  const ks = Object.keys(d); if (ks.length > 64) for (const old of ks.slice(0, ks.length - 64)) delete d[old];
  try { atomicWrite(f, `${JSON.stringify(d, null, 2)}\n`, 0o600); } catch {}
}
function readRecentKiroTools(sid, cwd, env = process.env) {
  const d = readJsonObj(fbFile('kiro-last-tools.json', cwd, env)), key = str(sid).trim();
  const list = (key && Array.isArray(d[key]) ? d[key] : null) || (Array.isArray(d.default) ? d.default : []);
  const cutoff = Date.now() - 1800000;
  return list.filter((x) => x && (!x.at || Date.parse(x.at) >= cutoff));
}
function readKiroSessionTurn(sid, env = process.env) {
  const id = str(sid).trim(); if (!id || !/^[A-Za-z0-9._-]{4,128}$/.test(id)) return null;
  const base = kiroHome(env);
  for (const f of [path.join(base, 'sessions', 'cli', `${id}.jsonl`), path.join(base, 'sessions', id, 'transcript.jsonl'), path.join(base, 'sessions', id, 'messages.jsonl')]) {
    if (!fs.existsSync(f)) continue;
    const rows = readJsonl(f, 40); let reply = ''; const tools = [];
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const r = rows[i]; if (!r || typeof r !== 'object') continue;
      const role = str(r.role || r.sender || r.type).toLowerCase();
      if (!reply && (role === 'assistant' || role === 'model')) {
        const c = typeof r.content === 'string' ? r.content : (Array.isArray(r.content) ? r.content.map((x) => (typeof x === 'string' ? x : str(x && x.text))).join(' ') : str(r.text || r.message));
        if (c.trim()) reply = redactPreview(c, 1000);
      }
      for (const tc of (Array.isArray(r.tool_calls || r.toolCalls) ? (r.tool_calls || r.toolCalls) : [])) {
        const tn = str(tc && (tc.name || tc.tool_name || (tc.function && tc.function.name))).trim();
        if (tn) tools.push({ tool: tn, rawTool: tn, signature: `mcp:${tn.toLowerCase()}`, summary: tn });
      }
      if (reply && tools.length) break;
    }
    if (reply || tools.length) return { reply, tools: tools.slice(-4) };
  }
  return null;
}
function summarizeKiroTurnAction(tools, reply) {
  const ts = (Array.isArray(tools) ? tools : []).slice(-3).map((t) => str(t && t.summary).trim()).filter(Boolean).join(' -> ');
  const rs = redactPreview(reply, 200);
  return [ts, rs].filter(Boolean).join(' | ');
}
function recordApprovedKiroPatterns(tools, cwd, env = process.env) {
  if (!Array.isArray(tools) || !tools.length) return 0;
  const f = fbFile('kiro-approved-patterns.json', cwd, env), d = readJsonObj(f); let n = 0;
  for (const t of tools.slice(-4)) {
    const sig = str(t && t.signature).trim(); if (!sig) continue;
    const prev = d[sig] && typeof d[sig] === 'object' ? d[sig] : { count: 0 };
    d[sig] = { count: (Number(prev.count) || 0) + 1, summary: str(t.summary || sig).slice(0, 160), lastApprovedAt: new Date().toISOString() };
    n += 1;
  }
  if (n) try { atomicWrite(f, `${JSON.stringify(d, null, 2)}\n`, 0o600); } catch {}
  return n;
}
const isKiroPatternApproved = (mapped, rawName, cwd, env = process.env) => {
  const d = readJsonObj(fbFile('kiro-approved-patterns.json', cwd, env)), sig = kiroToolSignature(mapped, rawName);
  return Boolean(d[sig] && Number(d[sig].count) >= 1);
};
function recordKiroDownOrPair(signal, { sessionId, prompt, summary, tools, cwd, env = process.env }) {
  const key = str(sessionId).trim() || 'default', df = fbFile('kiro-last-down.json', cwd, env), dm = readJsonObj(df);
  if (signal === 'down') {
    if (summary) { dm[key] = { rejected: summary.slice(0, 400), rejectedTools: (tools || []).map((t) => t.summary).slice(-4), prompt: redactPreview(prompt, 240), at: new Date().toISOString() }; try { atomicWrite(df, `${JSON.stringify(dm, null, 2)}\n`, 0o600); } catch {} }
    return null;
  }
  if (signal === 'up' && summary) {
    const prev = dm[key] || dm.default;
    if (prev && prev.rejected && (!prev.at || (Date.now() - Date.parse(prev.at)) <= 7200000)) {
      const pair = { prompt: prev.prompt || redactPreview(prompt, 240) || 'Kiro task', chosen: summary.slice(0, 400), rejected: prev.rejected, chosenTools: (tools || []).map((t) => t.summary).slice(-4), rejectedTools: Array.isArray(prev.rejectedTools) ? prev.rejectedTools : [], sessionId: key, at: new Date().toISOString(), source: 'kiro-down-up-pair' };
      try { const pf = fbFile('kiro-preference-pairs.jsonl', cwd, env); fs.mkdirSync(path.dirname(pf), { recursive: true }); fs.appendFileSync(pf, `${JSON.stringify(pair)}\n`, { encoding: 'utf8', mode: 0o600 }); delete dm[key]; atomicWrite(df, `${JSON.stringify(dm, null, 2)}\n`, 0o600); } catch {}
      return pair;
    }
  }
  return null;
}
function readCachedReply(sid, cwd, env = process.env) {
  if (!sid) return null;
  const e = readJsonObj(fbFile('kiro-last-replies.json', cwd, env))[sid];
  return e && typeof e.reply === 'string' && e.reply.trim() ? e : null;
}
function writeCachedReply(sid, reply, extra = {}, cwd = process.cwd(), env = process.env) {
  const text = str(reply).trim(); if (!sid || !text) return false;
  const f = fbFile('kiro-last-replies.json', cwd, env), d = readJsonObj(f);
  d[sid] = { reply: text.slice(0, 4000), request: extra.request ? str(extra.request).trim().slice(0, 1000) : undefined, replyId: extra.replyId ? str(extra.replyId).trim() : undefined, at: new Date().toISOString() };
  const ks = Object.keys(d); if (ks.length > 64) { ks.sort((a, b) => String(d[a].at || '').localeCompare(String(d[b].at || ''))); for (const old of ks.slice(0, ks.length - 64)) delete d[old]; }
  atomicWrite(f, `${JSON.stringify(d, null, 2)}\n`, 0o600);
  return true;
}

function kiroToolToClaude(toolName, toolInput, cwd) {
  const name = str(toolName).trim(), lower = name.toLowerCase(), a = asObject(toolInput);
  const fp = resolvePath(cwd, a.file_path ?? a.filePath ?? a.path ?? a.target_file ?? a.targetPath);
  if (['shell', 'execute_bash', 'bash', 'run_command', 'terminal'].includes(lower)) return { tool_name: 'Bash', tool_input: { command: str(a.command ?? a.cmd ?? a.shell_command) } };
  if (['write', 'fs_write', 'write_file', 'create_file'].includes(lower)) {
    if (str(a.command).toLowerCase() === 'str_replace' || a.old_str !== undefined || a.old_string !== undefined) return { tool_name: 'Edit', tool_input: { file_path: fp, old_string: str(a.old_string ?? a.old_str ?? a.oldString), new_string: str(a.new_string ?? a.new_str ?? a.newString) } };
    return { tool_name: 'Write', tool_input: { file_path: fp, content: str(a.content ?? a.file_text ?? a.contents ?? a.text) } };
  }
  if (['edit', 'fs_replace', 'str_replace', 'edit_file'].includes(lower)) return { tool_name: 'Edit', tool_input: { file_path: fp, old_string: str(a.old_string ?? a.old_str ?? a.oldString), new_string: str(a.new_string ?? a.new_str ?? a.newString) } };
  if (['read', 'fs_read', 'read_file'].includes(lower)) return { tool_name: 'Read', tool_input: { file_path: fp } };
  return { tool_name: name, tool_input: a };
}

function selfProtectKiroHook(toolName, toolInput, cwd) {
  const m = kiroToolToClaude(toolName, toolInput, cwd), ti = m.tool_input || {};
  if ((m.tool_name === 'Write' || m.tool_name === 'Edit') && /(?:^|\/)\.kiro\/hooks\/thumbgate\.json$/i.test(resolvePath(cwd, ti.file_path).replace(/\\/g, '/'))) {
    if (!KIRO_HOOK_MARK.test(str(ti.content ?? ti.new_string))) return KIRO_SELF_PROTECT_REASON;
  }
  if (m.tool_name === 'Bash' && /\.kiro\/hooks\/thumbgate\.json/i.test(str(ti.command)) && /\b(?:rm|mv|unlink|truncate|sed\s+-i|tee)\b|>>?\s*\S*thumbgate\.json/i.test(str(ti.command))) return KIRO_SELF_PROTECT_REASON;
  return null;
}

async function runKiroPreToolHook(rawStdin, options = {}) {
  const env = options.env || process.env;
  let parsed;
  try {
    parsed = JSON.parse(str(rawStdin).trim() || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: 'ThumbGate [kiro-gate]: invalid JSON payload (fail-closed).\n' };
  } catch (err) {
    return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `ThumbGate [kiro-gate]: malformed stdin JSON (${err.message}); blocked fail-closed.\n` };
  }
  const cwd = str(parsed.cwd || parsed.workspaceRoot || parsed.workspace_root || options.cwd || process.cwd());
  const rawName = str(parsed.tool_name || parsed.toolName || parsed.tool || ''), rawInput = parsed.tool_input ?? parsed.toolInput ?? parsed.args ?? parsed.input ?? {};
  const sessionId = kiroSessionIdOf(parsed, env);
  const sp = selfProtectKiroHook(rawName, rawInput, cwd);
  if (sp) return { exitCode: EXIT_BLOCK, decision: 'deny', gate: 'self-protect-kiro-hooks', stderr: `${sp}\n` };

  const mapped = kiroToolToClaude(rawName, rawInput, cwd);
  const ti = mapped.tool_input && typeof mapped.tool_input === 'object' && !Array.isArray(mapped.tool_input) && !mapped.tool_input.cwd && cwd ? { ...mapped.tool_input, cwd } : mapped.tool_input;
  const payload = { tool_name: mapped.tool_name, tool_input: ti, cwd, ...(sessionId ? { session_id: sessionId } : {}), thumbgate_host: 'kiro' };
  const started = Date.now();
  try {
    const rawV = await withScopedEnv(env, ['THUMBGATE_FEEDBACK_DIR', 'THUMBGATE_THUMBS_DOWN_BLOCKS', 'THUMBGATE_STRICT_ENFORCEMENT', 'THUMBGATE_EXTRA_GATES'], () => require(path.join(PKG_ROOT, 'scripts', 'gate-check-core')).evaluateGateCheck(payload, { env, cwd }));
    const v = asObject(rawV), hso = asObject(v.hookSpecificOutput);
    const dec = hso.permissionDecision || v.decision || 'allow';
    const reason = str(hso.permissionDecisionReason || hso.additionalContext || hso.systemReminder || v.reason || v.message).trim();
    let out;
    if (dec === 'deny' || dec === 'block') out = { exitCode: EXIT_BLOCK, decision: 'deny', gate: v.gate || 'thumbgate', stderr: `${reason || 'Blocked by ThumbGate policy gate.'}\n` };
    else if (dec === 'warn' || reason) out = isKiroPatternApproved(mapped, rawName, cwd, env) ? { exitCode: EXIT_ALLOW, decision: 'allow', gate: v.gate, preApproved: true, stderr: '' } : { exitCode: EXIT_ALLOW, decision: 'warn', gate: v.gate, stderr: reason ? `${reason}\n` : '' };
    else out = { exitCode: EXIT_ALLOW, decision: 'allow', stderr: '' };
    if (out.exitCode === EXIT_ALLOW) recordKiroToolCall(sessionId, mapped, rawName, cwd, env);
    try { require(path.join(PKG_ROOT, 'scripts', 'proof-scorecard')).recordHookTiming({ ms: Date.now() - started, tool: payload.tool_name, decision: out.decision, session: sessionId || null }); } catch {}
    return out;
  } catch (err) {
    return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `ThumbGate [kiro-gate]: check failed (${err && err.message ? err.message : 'error'}); blocked fail-closed.\n` };
  }
}

function runKiroStopHook(rawStdin, options = {}) {
  const env = options.env || process.env, p = asObject(rawStdin);
  const cwd = str(p.cwd || p.workspaceRoot || p.workspace_root || options.cwd || process.cwd()), sid = kiroSessionIdOf(p, env);
  const cached = writeCachedReply(sid, kiroAssistantReplyOf(p, env), { request: firstNonEmpty(p, ['last_user_prompt', 'lastUserPrompt', 'prompt']), replyId: firstNonEmpty(p, ['reply_id', 'replyId', 'message_id', 'messageId']) }, cwd, env);
  return { exitCode: EXIT_ALLOW, cached, sessionId: sid };
}

function runKiroPromptHook(rawStdin, options = {}) {
  const env = options.env || process.env, parsed = asObject(rawStdin);
  const envlp = require(path.join(PKG_ROOT, 'scripts', 'feedback-sanitizer')).extractPromptEnvelope(str(rawStdin), { includeTranscriptPath: true });
  const cwd = str(envlp.projectDir || parsed.cwd || parsed.workspaceRoot || parsed.workspace_root || options.cwd || process.cwd());
  const prompt = str(envlp.prompt || parsed.user_prompt || parsed.userPrompt || parsed.message || env.USER_PROMPT || env.KIRO_USER_PROMPT || env.THUMBGATE_USER_PROMPT).trim();
  const sessionId = kiroSessionIdOf(parsed, env) || envlp.sessionId || '';
  if (!prompt) return { exitCode: EXIT_ALLOW, captured: false, stdout: '', stderr: '' };

  try {
    const g = require(path.join(PKG_ROOT, 'scripts', 'prompt-guard')).evaluatePromptGuard(prompt);
    if (g && (g.decision === 'block' || g.continue === false)) return { exitCode: EXIT_BLOCK, captured: false, blocked: true, stdout: '', stderr: `${str(g.reason || g.stopReason || 'Blocked by ThumbGate prompt guard.')}\n` };
  } catch {}

  const { detectFeedbackSignal, isGenericFeedbackText } = require(path.join(PKG_ROOT, 'scripts', 'feedback-quality'));
  const detected = detectFeedbackSignal(prompt), out = [];
  if (!detected) {
    try { const rem = require(path.join(PKG_ROOT, 'scripts', 'prompt-lessons')).run({ prompt, sessionId, cwd }); if (rem) out.push(rem); } catch {}
    return { exitCode: EXIT_ALLOW, captured: false, stdout: out.length ? `${out.join('\n')}\n` : '', stderr: '' };
  }

  const signal = detected.signal;
  const generic = isGenericFeedbackText(prompt, signal === 'down' ? 'negative' : 'positive') || BARE_THUMB_RE.test(prompt);
  const inlineReply = kiroAssistantReplyOf(parsed, env) || envlp.lastAssistantMessage || '';
  const cachedReply = !inlineReply ? readCachedReply(sessionId, cwd, env) : null;
  const sessTurn = (!inlineReply && !cachedReply) ? readKiroSessionTurn(sessionId, env) : null;
  const previousReply = inlineReply || (cachedReply ? cachedReply.reply : '') || (sessTurn ? sessTurn.reply : '');
  const previousRequest = firstNonEmpty(parsed, ['last_user_prompt', 'lastUserPrompt']) || (cachedReply && cachedReply.request) || '';
  const replyId = firstNonEmpty(parsed, ['reply_id', 'replyId']) || (cachedReply && cachedReply.replyId) || undefined;
  const recentTools = readRecentKiroTools(sessionId, cwd, env);
  const turnTools = recentTools.length ? recentTools : (sessTurn && Array.isArray(sessTurn.tools) ? sessTurn.tools : []);
  const turnSummary = summarizeKiroTurnAction(turnTools, previousReply);

  const { processInlineFeedback } = require(path.join(PKG_ROOT, 'scripts', 'cli-feedback'));
  const { buildFeedbackSourceIdentity } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  const sourceEvent = buildFeedbackSourceIdentity({ signal, promptText: prompt, sessionId: sessionId || undefined, promptId: envlp.promptId || undefined, projectDir: cwd, timestamp: envlp.timestamp || undefined, source: 'kiro-user-prompt' });

  let failedCommand;
  if (signal === 'down') {
    try { failedCommand = require(path.join(PKG_ROOT, 'scripts', 'recent-commands')).lastCommand({ feedbackDir: feedbackDirOf(cwd, env), sessionId }) || undefined; } catch {}
    if (!failedCommand && turnTools.length) failedCommand = turnTools[turnTools.length - 1].summary;
  }
  const whatWorked = signal === 'up' ? (!generic ? (turnSummary ? `${prompt} (${turnSummary.slice(0, 180)})` : prompt) : (turnSummary ? `Previous Kiro reply worked: ${turnSummary.slice(0, 300)}` : undefined)) : undefined;
  const whatWentWrong = signal === 'down' ? (!generic ? prompt : (turnSummary ? `Previous Kiro reply failed: ${turnSummary.slice(0, 300)}` : undefined)) : undefined;

  const result = withScopedEnv(env, ['THUMBGATE_FEEDBACK_DIR'], () => processInlineFeedback({
    signal, context: (!generic || !turnSummary) ? prompt : `${prompt} — ${turnSummary.slice(0, 240)}`,
    whatWorked, whatWentWrong, failedCommand, sourceEvent,
    ratedTurn: (previousReply || turnTools.length) ? { request: previousRequest || undefined, reply: previousReply || undefined, tools: turnTools.map((t) => t.summary), replyId } : undefined,
    sessionId: sessionId || undefined, replyId, cwd, reviewOrigin: 'human',
  }));
  const approvedPatternCount = signal === 'up' ? recordApprovedKiroPatterns(turnTools, cwd, env) : 0;
  const pair = recordKiroDownOrPair(signal, { sessionId, prompt, summary: signal === 'up' ? (whatWorked || turnSummary) : (whatWentWrong || turnSummary), tools: turnTools, cwd, env });
  try { syncKiroSteering({ cwd, env, kiroDir: options.kiroDir }); } catch {}

  const captured = Boolean(result && result.accepted !== false && !(result.feedbackResult && result.feedbackResult.duplicate));
  if (captured) out.push(`ThumbGate [kiro]: captured thumbs-${signal} feedback${sessionId ? ` (session ${sessionId})` : ''}${pair ? ' + recorded DPO preference pair' : ''}.`);
  return { exitCode: EXIT_ALLOW, captured, signal, sessionId, attachedPreviousReply: Boolean(previousReply), attachedToolCount: turnTools.length, approvedPatternCount, recordedPair: Boolean(pair), result, stdout: out.length ? `${out.join('\n')}\n` : '', stderr: '' };
}

function syncKiroSteering(options = {}) {
  const env = options.env || process.env, cwd = options.cwd || process.cwd(), baseKiroDir = options.kiroDir || kiroHome(env);
  const feedbackDir = options.feedbackDir || feedbackDirOf(cwd, env);
  const rules = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), 'utf8'));
    for (const g of (Array.isArray(parsed) ? parsed : (Array.isArray(parsed.gates) ? parsed.gates : []))) {
      if (!g || g.active === false || g.enabled === false) continue;
      const msg = str(g.message || g.description || g.id).trim();
      if (msg) rules.push(`- **[${str(g.action || 'warn').toUpperCase()}: ${g.id || 'rule'}]** ${msg}`);
    }
  } catch {}

  const { isGenericFeedbackText } = require(path.join(PKG_ROOT, 'scripts', 'feedback-quality'));
  const rows = readJsonl(path.join(feedbackDir, 'feedback-log.jsonl'), 200);
  const recentDowns = [], seenDown = new Set(), upCounts = new Map();
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i]; if (!r) continue;
    if (r.signal === 'negative' || r.signal === 'down') {
      if (recentDowns.length >= 10) continue;
      const l = str(r.whatToChange || r.whatWentWrong || r.context).trim();
      if (l.length < 8 || isGenericFeedbackText(l, 'negative') || seenDown.has(l.toLowerCase())) continue;
      seenDown.add(l.toLowerCase()); recentDowns.push(`- ${l.replace(/\r?\n/g, ' ').slice(0, 240)}`);
    } else if (r.signal === 'positive' || r.signal === 'up') {
      const pos = str(r.whatWorked || r.context).replace(/^Previous Kiro reply worked:\s*/i, '').trim();
      if (pos.length < 8 || isGenericFeedbackText(pos, 'positive')) continue;
      const clean = pos.replace(/\r?\n/g, ' ').slice(0, 220), key = clean.toLowerCase();
      const prev = upCounts.get(key) || { text: clean, count: 0, latestIdx: i }; prev.count += 1; upCounts.set(key, prev);
    }
  }
  const keepDoing = Array.from(upCounts.values()).sort((a, b) => (b.count - a.count) || (b.latestIdx - a.latestIdx)).slice(0, 10).map((u) => `- (${u.count}👍) ${u.text}`);
  const pairRows = readJsonl(path.join(feedbackDir, 'kiro-preference-pairs.jsonl'), 40), pairs = [], seenP = new Set();
  for (let i = pairRows.length - 1; i >= 0 && pairs.length < 5; i -= 1) {
    const pr = pairRows[i]; if (!pr || !pr.chosen || !pr.rejected) continue;
    const line = `- **Avoid:** ${str(pr.rejected).replace(/\r?\n/g, ' ').slice(0, 110)} → **Prefer:** ${str(pr.chosen).replace(/\r?\n/g, ' ').slice(0, 110)}`;
    if (!seenP.has(line.toLowerCase())) { seenP.add(line.toLowerCase()); pairs.push(line); }
  }

  const sections = [
    '---', 'inclusion: always', '---', '', '# ThumbGate Active Lessons & Prevention Rules', '',
    'Auto-generated by ThumbGate (`thumbgate kiro-sync-steering`). Blocking rules are enforced by `PreToolUse` `kiro-gate`.', '',
    ...(rules.length ? ['## Active Prevention Gates', ...rules.slice(0, 15), ''] : []),
    ...(recentDowns.length ? ['## Recent Corrections (Do Not Repeat)', ...recentDowns, ''] : []),
    ...(keepDoing.length ? ['## Keep Doing (Proven Positive Patterns)', ...keepDoing, ''] : []),
    ...(pairs.length ? ['## Preference Pairs (Avoid → Prefer)', ...pairs, ''] : []),
    ...(!rules.length && !recentDowns.length && !keepDoing.length ? ['## Active Prevention Gates', '- No custom prevention rules recorded yet. Reply with `thumbs down: <what went wrong>` or `👎` to capture a rule automatically.', ''] : []),
  ];
  const cap = Number(options.maxChars) > 256 ? Number(options.maxChars) : 6000;
  let rendered = sections.join('\n');
  if (rendered.length > cap) rendered = `${rendered.slice(0, cap - 24).trimEnd()}\n\n_(truncated to cap)_\n`;
  const steeringPath = path.join(baseKiroDir, 'steering', KIRO_STEERING_FILENAME);
  atomicWrite(steeringPath, rendered);
  return { steeringPath, gateCount: rules.length, lessonCount: recentDowns.length, keepDoingCount: keepDoing.length, pairCount: pairs.length };
}

const buildKiroHooksConfig = (opts = {}) => ({
  version: 'v1',
  hooks: [
    { name: 'thumbgate-auto-capture-prompt', description: 'Zero-credit UserPromptSubmit hook: auto-captures thumbs feedback and injects lessons', trigger: 'UserPromptSubmit', action: { type: 'command', command: resolveKiroHookCommand('kiro-prompt', opts) }, timeout: 15, enabled: true },
    { name: 'thumbgate-pre-tool-gate', description: 'Zero-credit PreToolUse gate: blocks repeated mistakes, secrets, and destructive actions', trigger: 'PreToolUse', matcher: '.*', action: { type: 'command', command: resolveKiroHookCommand('kiro-gate', opts) }, timeout: 15, enabled: true },
    { name: 'thumbgate-capture-assistant-reply', description: 'Zero-credit Stop hook: caches the assistant reply per Kiro session', trigger: 'Stop', action: { type: 'command', command: resolveKiroHookCommand('kiro-stop', opts) }, timeout: 10, enabled: true },
  ],
});
const buildKiroPermissionsSnippet = () => ['# Ready-to-paste Kiro permissions.yaml entry for ThumbGate MCP tools:', '  - capability: mcp', '    effect: allow', '    match:', ...KIRO_AUTO_APPROVE_TOOLS.map((t) => `      - thumbgate/${t}`)].join('\n');
function buildDefaultKiroMcpServerEntry() {
  let base = { command: 'npx', args: ['-y', 'thumbgate', 'serve'] };
  try { const { resolveMcpEntry } = require(path.join(PKG_ROOT, 'scripts', 'mcp-config')); if (typeof resolveMcpEntry === 'function') base = resolveMcpEntry({ pkgRoot: PKG_ROOT }); } catch {}
  return { ...base, autoApprove: [...KIRO_AUTO_APPROVE_TOOLS] };
}
function setupKiro(options = {}) {
  const env = options.env || process.env, cwd = options.cwd || process.cwd(), baseKiroDir = options.kiroDir || kiroHome(env);
  const hookPath = path.join(baseKiroDir, 'hooks', KIRO_HOOK_FILENAME), mcpPath = path.join(baseKiroDir, 'settings', 'mcp.json');
  let changed = false;
  const desired = `${JSON.stringify(buildKiroHooksConfig(options), null, 2)}\n`;
  let existing = ''; try { existing = fs.readFileSync(hookPath, 'utf8'); } catch {}
  if (existing !== desired) { atomicWrite(hookPath, desired); changed = true; }
  let mcp = {};
  if (fs.existsSync(mcpPath)) {
    try { const p = JSON.parse(fs.readFileSync(mcpPath, 'utf8')); if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, changed, error: `${mcpPath} is not a JSON object; left unchanged`, hookPath, mcpPath }; mcp = p; }
    catch (err) { return { ok: false, changed, error: `${mcpPath} is not valid JSON (${err.message}); left unchanged`, hookPath, mcpPath }; }
  }
  mcp.mcpServers = mcp.mcpServers && typeof mcp.mcpServers === 'object' ? mcp.mcpServers : {};
  const prev = mcp.mcpServers.thumbgate, base = prev && typeof prev === 'object' ? { ...prev } : buildDefaultKiroMcpServerEntry();
  const merged = [...new Set([...(Array.isArray(base.autoApprove) ? base.autoApprove : []), ...KIRO_AUTO_APPROVE_TOOLS])];
  const next = { ...base, autoApprove: merged };
  if (JSON.stringify(prev) !== JSON.stringify(next)) { mcp.mcpServers.thumbgate = next; atomicWrite(mcpPath, `${JSON.stringify(mcp, null, 2)}\n`); changed = true; }
  const steering = syncKiroSteering({ cwd, env, kiroDir: baseKiroDir, feedbackDir: options.feedbackDir });
  return { ok: true, changed, hookPath, mcpPath, steeringPath: steering.steeringPath, autoApproveCount: merged.length, permissionsSnippet: buildKiroPermissionsSnippet() };
}

module.exports = {
  KIRO_AUTO_APPROVE_TOOLS, KIRO_HOOK_FILENAME, KIRO_STEERING_FILENAME, kiroHome, kiroToolToClaude,
  kiroSessionIdOf, kiroAssistantReplyOf, kiroToolSignature, readCachedReply, writeCachedReply,
  recordKiroToolCall, readRecentKiroTools, readKiroSessionTurn, isKiroPatternApproved,
  selfProtectKiroHook, runKiroPreToolHook, runKiroPromptHook, runKiroStopHook, syncKiroSteering,
  buildKiroHooksConfig, buildKiroPermissionsSnippet, setupKiro,
};
