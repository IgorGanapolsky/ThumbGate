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
// content exception. A shell command that names .kiro is denied when any part of it could write, move or delete
// (shellMayMutate); plain reads such as ls, cat, grep, tail and find without -delete/-exec pass.
const KIRO_NAME_RE = /(\.kiro|\.k[^\s/'"]*[*?[]\S*|\.\[[^\s/]*iro)/i; // .kiro in any case, or a glob that can expand to it
const KIRO_CWD_RE = /(^|[\\/])\.kiro([\\/]|$)/i; // a shell that already sits inside .kiro needs no .kiro in its text
// A shell command that names .kiro passes only when every part of it is a known read. Anything the check cannot read as a
// plain read (an unknown word, a wrapper, a variable or substitution as the command, a shell or interpreter, a heredoc, a
// redirect that writes a file) is refused, so a missed form fails closed. Nothing here is a sandbox: see the note above.
const READ_WORDS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'stat', 'du', 'grep', 'egrep', 'fgrep', 'pwd', 'echo', 'printf',
  'basename', 'dirname', 'realpath', 'readlink', 'jq', 'cut', 'tr', 'nl', 'diff', 'cmp', 'which', 'true', 'test', '[', 'cd', 'find', 'sort', 'git']);
const GIT_READ_SUBCOMMANDS = new Set(['log', 'show', 'diff', 'status', 'ls-files', 'blame', 'rev-parse', 'shortlog', 'describe']);
const FIND_WRITE_FLAGS = /^-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/;

function segmentIsRead(words) {
  const word = words[0];
  const rest = words.slice(1);
  if (!word || !READ_WORDS.has(word)) return false;
  if (word === 'find') return !rest.some((w) => FIND_WRITE_FLAGS.test(w));
  if (word === 'sort') return rest.every((w) => !w.startsWith('-') || /^-[bdfgiMhnRrsuVz]+$/.test(w)) && rest.filter((w) => !w.startsWith('-')).length <= 8; // short read-only flags only: no -o, no long options
  if (word === 'tail') return !rest.some((w) => /^-[A-Za-z]*[fF]|^--(f|follow|retry)/.test(w)); // follow never ends
  if (word === 'git') {
    const args = rest[0] === '--no-pager' ? rest.slice(1) : rest;
    if (!GIT_READ_SUBCOMMANDS.has(args[0])) return false;
    // git and GNU tools accept unambiguous abbreviations of long options (--out for --output), so match by prefix.
    const abbreviates = (w, full) => w.startsWith('--') && w.length > 2 && full.startsWith(w.split('=')[0]);
    return !args.slice(1).some((w) => /^-[A-Za-z]*[oc]/.test(w) || ['--output', '--ext-diff', '--textconv', '--exec-path', '--config', '--open-files-in-pager'].some((full) => abbreviates(w, full)));
  }
  return true;
}

/** True unless the shell command is made only of known reads. Used when the command names .kiro. */
function shellMayMutate(command) {
  const cmd = str(command);
  if (/<<|\$|\x60|[(){}]|<\(|>\(/.test(cmd)) return true; // heredoc, any variable or substitution, subshell, group, process substitution
  if (/(^|[^<&\d])\d*>>?\|?\s*(?!&)(?!\/dev\/null\b)\S/.test(cmd.replace(/\d?>&\d/g, ''))) return true; // a redirect that writes a file
  for (const seg of cmd.replace(/\d?>&\d/g, '').split(/;|&&|\|\||\||&|\n/)) {
    const words = seg.replace(/['"]/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    if (!segmentIsRead(words)) return true;
  }
  return false;
}
const SELF_PROTECT_REASON = 'ThumbGate [GATE:self-protect-kiro-hooks]: this would change or remove the ThumbGate hooks in .kiro/hooks. '
  + 'Leave them as they are. If the person wants a change, tell them what to edit.';

/** Deny reason when a Kiro call would rewrite or delete the ThumbGate hooks, else null. */
function selfProtectReason(toolName, toolInput, cwd = process.cwd()) {
  const mapped = kiroToolToClaude(toolName, toolInput);
  const a = mapped.tool_input;
  if (mapped.tool_name === 'Bash') {
    const c = str(a.command);
    const plain = c.replace(/['"\\]/g, ''); // .k""iro and .k\\iro name the same folder
    return (KIRO_NAME_RE.test(c) || KIRO_NAME_RE.test(plain) || /thumbgate\.json/i.test(plain) || KIRO_CWD_RE.test(str(cwd))) && shellMayMutate(c) ? SELF_PROTECT_REASON : null;
  }
  if (mapped.tool_name === 'Write' || mapped.tool_name === 'Edit') {
    const raw = str(a.file_path).replace(/\\/g, '/');
    if (!raw) return null;
    const abs = path.posix.normalize(raw.startsWith('/') ? raw : `${str(cwd).replace(/\\/g, '/')}/${raw}`);
    return /(^|\/)\.kiro(\/hooks(\/|$)|$)/.test(abs) ? SELF_PROTECT_REASON : null;
  }
  return null;
}

/** "PreToolUse", "preToolUse", "pre_tool_use" and "Pre Tool Use" all name the same event. */
function eventKey(name) { return str(name).toLowerCase().replace(/[^a-z]/g, ''); }

/** Run the gate for one Kiro PreToolUse payload (stdin text). Never throws. */
async function runKiroGate(stdinText, { global = false } = {}) {
  let payload;
  try {
    payload = str(stdinText).trim() ? JSON.parse(stdinText) : {};
  } catch (err) {
    if (global) applySharedStore(process.cwd());
    recordHostEvent(process.cwd(), { kind: 'gate', decision: 'deny', error: true });
    return failClosed(new Error(`invalid hook JSON: ${err.message}`));
  }
  if (payload.hook_event_name && eventKey(payload.hook_event_name) !== 'pretooluse') return { exitCode: EXIT_ALLOW, decision: 'allow', stderr: '' };
  if (!str(payload.tool_name).trim()) {
    if (global) applySharedStore(str(payload.cwd) || process.cwd());
    recordHostEvent(payload.cwd, { kind: 'gate', decision: 'deny', error: true });
  }
  if (!str(payload.tool_name).trim()) return failClosed(new Error('hook payload has no tool_name'));
  try {
    const cwd = str(payload.cwd) || process.cwd();
    if (global) applySharedStore(cwd);
    const guard = selfProtectReason(payload.tool_name, payload.tool_input, cwd);
    if (guard) {
      recordHostEvent(cwd, { kind: 'gate', decision: 'deny', guard: 'self-protect' });
      return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `${guard}\n` };
    }
    const input = {
      ...kiroToolToClaude(payload.tool_name, payload.tool_input),
      cwd,
      thumbgate_host: 'kiro',
      ...(payload.session_id ? { session_id: String(payload.session_id) } : {}),
    };
    const { runAsync } = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
    const verdict = await runAsync(input);
    const out = require('./pax-hook-gate').verdictToPax(verdict);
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

// Person-typed recovery prompts (override, protected-file approval, break glass): the shared handler in hook-auto-capture validates them strictly, so forward every candidate and show its answer.
const OVERRIDE_PROMPT = /^\s*(?:thumbgate\s+)?(?:approve\b|break[\s-]?glass\b|(?:an?\s+|the\s+)?(?:admin(?:istrator)?\s+)?(?:override|unblock)\b)/i;
const BARE_DOWN = /^\s*(?:👎|:-1:|-1|thumbs?\s*down)[\s.!]*$/i;

/**
 * Prompt Submit: store a typed thumbs up or down exactly like Claude Code's capture, and on a bare thumbs-down
 * add one line to the agent's context asking what to do instead. Returns the text for stdout (may be empty).
 */
function runKiroCapture({ prompt, sessionId = '', cwd = process.cwd(), global = false, cli = path.join(PKG_ROOT, 'bin', 'cli.js'), spawn = spawnSync } = {}) {
  const text = str(prompt);
  if (!text.trim()) return { exitCode: EXIT_ALLOW, stdout: '' };
  const { classifyPrompt } = require('./kiro-thumbs-loop');
  const signal = classifyPrompt(text);
  // "go ahead" and similar release a thumbs-down hold; the shared capture handler owns that, so forward them too.
  let release = false;
  try { release = require('./send-gate').isReleasePrompt(text); } catch { release = false; }
  const thumb = isExplicitThumb(text, signal);
  // "admin override, go ahead" and "override <id> for 1h: <reason>" are recovery prompts the shared handler grants; forward them and show its answer.
  const override = OVERRIDE_PROMPT.test(text);
  if (!thumb && !release && !override) return { exitCode: EXIT_ALLOW, stdout: '' };
  if (global) applySharedStore(cwd);
  if (thumb) {
    try { // what was rated: this session's last reply, saved by the Agent Stop hook
      const { resolveFeedbackDir } = require('./feedback-paths');
      const kept = readKeptReply(resolveFeedbackDir({ cwd }), str(sessionId));
      recordHostEvent(cwd, { kind: 'subject', found: Boolean(kept) }); // shows when session ids do not match
      if (kept) {
        const { loadOptionalModule } = require('./private-core-boundary');
        const distiller = loadOptionalModule(path.join(__dirname, 'feedback-history-distiller'), () => ({ recordConversationEntry: () => ({ recorded: false }) }));
        distiller.recordConversationEntry({ author: 'assistant', text: kept, source: 'kiro_agent_stop' }, { feedbackDir: resolveFeedbackDir({ cwd }), cwd });
      }
    } catch { /* a thumb is stored with or without its subject */ }
  }
  const input = JSON.stringify({ prompt: text, cwd, hook_event_name: 'UserPromptSubmit', thumbgate_host: 'kiro', ...(sessionId ? { session_id: String(sessionId) } : {}) });
  const child = spawn(process.execPath, [cli, 'hook-auto-capture'], { input, cwd, env: process.env, encoding: 'utf8', timeout: 14000 });
  if (override && !thumb) return { exitCode: EXIT_ALLOW, stdout: str(child && child.stdout) };
  if (!thumb) return { exitCode: EXIT_ALLOW, stdout: '' };
  if (!child || child.error || child.signal || child.status !== 0) {
    return { exitCode: EXIT_ALLOW, stdout: `ThumbGate could not store that thumbs ${signal.signal}. Tell the person it was not saved.\n` };
  }
  recordHostEvent(cwd, { kind: 'capture', signal: signal.signal });
  const ack = `ThumbGate stored a thumbs ${signal.signal}.`;
  if (BARE_DOWN.test(text)) {
    return { exitCode: EXIT_ALLOW, stdout: `${ack} Ask the person one short question: "What should I do instead?" Then save the answer with the ThumbGate capture_feedback tool (what_to_change).\n` };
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
    // Per kiro.dev/docs/hooks, `timeout` and `enabled` sit on the hook entry, beside `action`. The prompt trigger is
    // UserPromptSubmit: that wire string is in kiro-cli 3.14.0 (checked with `strings`); the docs only say "Prompt Submit".
    { name: 'ThumbGate gate check', trigger: 'PreToolUse', action: { type: 'command', command: 'thumbgate kiro-gate' }, timeout: 20, enabled: true },
    { name: 'ThumbGate thumbs capture', trigger: 'UserPromptSubmit', action: { type: 'command', command: 'thumbgate kiro-capture' }, timeout: 20, enabled: true },
    // Agent Stop: keeps the agent's last reply so a later "thumbs up" says what it was about (see runKiroRemember).
    { name: 'ThumbGate remember last reply', trigger: 'Stop', action: { type: 'command', command: 'thumbgate kiro-remember' }, timeout: 20, enabled: true },
  ],
};

// ~/.kiro/hooks fires in every folder Kiro opens, and the person did not pick each repo. With --global, a folder that has
// no ThumbGate store of its own keeps its thumbs and gate lessons in one shared ~/.thumbgate/kiro, so no repo collects a
// .thumbgate/ folder. A folder that already has a store, or an explicit THUMBGATE_FEEDBACK_DIR, is left alone.
/**
 * Kiro Agent Stop hook: keeps the end of the agent's last reply for this session, so a thumbs up or down typed next is
 * saved with what it rated. The payload field is not documented for Stop; kiro-cli 3.14.0 names `assistant_response` and
 * Subagent Stop documents `last_assistant_message`, so both are read. No reply text or no session id means nothing is kept.
 * The reply goes in a small file per session (not in the shared conversation window), and only that session's thumb reads it
 * back, within two hours, so a second Kiro window or an old reply never lands on the wrong lesson. Never blocks and prints
 * nothing (the output of a hook can be added to the agent's context).
 */
const REPLY_MAX_AGE_MS = 2 * 60 * 60 * 1000;
function replyFile(feedbackDir, sessionId) {
  const crypto = require('crypto');
  return path.join(feedbackDir, 'kiro-replies', `${crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 16)}.json`);
}

function runKiroRemember(stdinText, { global = false } = {}) {
  const done = { exitCode: EXIT_ALLOW, stdout: '' };
  let cwd = process.cwd();
  let stored = false;
  try {
    const payload = str(stdinText).trim() ? JSON.parse(stdinText) : {};
    cwd = str(payload.cwd) || cwd;
    const reply = [payload.assistant_response, payload.last_assistant_message, payload.response].find((v) => typeof v === 'string' && v.trim());
    const sessionId = str(payload.session_id);
    if (global) applySharedStore(cwd);
    if (reply && sessionId) {
      const { resolveFeedbackDir } = require('./feedback-paths');
      const dir = path.join(resolveFeedbackDir({ cwd }), 'kiro-replies');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const now = Date.now();
      for (const f of fs.readdirSync(dir)) { // drop replies older than a day so the folder stays small
        try { if (now - fs.statSync(path.join(dir, f)).mtimeMs > 24 * 60 * 60 * 1000) fs.unlinkSync(path.join(dir, f)); } catch { /* best effort */ }
      }
      const { redactSecretsDeep } = require('./secret-redaction');
      const text = redactSecretsDeep(reply.trim()).slice(-1500); // redact the whole reply first, so a secret cut by the limit still goes
      const file = replyFile(resolveFeedbackDir({ cwd }), sessionId);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ at: now, text }), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file); // a thumb never reads a half-written file
      stored = true;
    }
  } catch { /* remembering a reply never changes what the agent does */ }
  recordHostEvent(cwd, { kind: 'remember', stored });
  return done;
}

/** The kept reply for a session, only when it is fresh. Else null. */
function readKeptReply(feedbackDir, sessionId) {
  if (!sessionId) return null;
  try {
    const row = JSON.parse(fs.readFileSync(replyFile(feedbackDir, sessionId), 'utf8'));
    if (row && typeof row.text === 'string' && row.text && Date.now() - Number(row.at) <= REPLY_MAX_AGE_MS) return row.text;
  } catch { /* none kept */ }
  return null;
}

const KIRO_SHARED_STORE = () => path.join(os.homedir(), '.thumbgate', 'kiro');
function applySharedStore(cwd, env = process.env) {
  if (env.THUMBGATE_FEEDBACK_DIR) return env.THUMBGATE_FEEDBACK_DIR;
  // The folder Kiro opened decides the store, not a project another tool exported into this shell.
  delete env.CLAUDE_PROJECT_DIR;
  delete env.THUMBGATE_PROJECT_DIR;
  const start = path.resolve(cwd || process.cwd());
  try {
    const { resolveFeedbackDir } = require('./feedback-paths');
    if (fs.existsSync(resolveFeedbackDir({ cwd: start, env }))) return null;
  } catch { return null; } // a data scope or an unreadable path: change nothing, never write outside it
  // Kiro can be opened in a subfolder of a repo that has its own store: use that store, not the shared one. Only the repo
  // root counts (the nearest parent holding .git, below the home folder); an unrelated parent such as /tmp never does.
  const home = path.resolve(os.homedir());
  let dir = path.dirname(start);
  for (let i = 0; i < 12 && dir !== home && dir !== path.dirname(dir); i += 1, dir = path.dirname(dir)) {
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    for (const rel of ['.thumbgate', '.thumbgate-compat', path.join('.claude', 'memory', 'feedback')]) {
      const candidate = path.join(dir, rel);
      if (fs.existsSync(candidate)) { env.THUMBGATE_FEEDBACK_DIR = candidate; return candidate; }
    }
    break;
  }
  env.THUMBGATE_FEEDBACK_DIR = KIRO_SHARED_STORE();
  try {
    fs.mkdirSync(env.THUMBGATE_FEEDBACK_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(env.THUMBGATE_FEEDBACK_DIR, 0o700); // an older, wider folder is tightened too
  } catch { /* the store is created on first write */ }
  return env.THUMBGATE_FEEDBACK_DIR;
}

const KIRO_HOOKS_GLOBAL = {
  ...KIRO_HOOKS,
  hooks: KIRO_HOOKS.hooks.map((h) => ({ ...h, action: { ...h.action, command: `${h.action.command} --global` } })),
};

module.exports = { runKiroRemember, applySharedStore, KIRO_HOOKS_GLOBAL, selfProtectReason, isExplicitThumb, hostCounts, recordHostEvent, EXIT_ALLOW, EXIT_BLOCK, KIRO_HOOKS, kiroToolToClaude, runKiroGate, runKiroCapture, buildSteering, syncSteering };
