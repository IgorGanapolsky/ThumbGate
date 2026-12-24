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
const KIRO_NAME_RE = /(^|[\\/\s'"=])\.kiro(?=$|[\\/\s'";|&)>])/;
const SHELL_MUTATION_RE = /(^|[\s;|&('"`])(rm|mv|cp|tee|truncate|dd|install|ln|chmod|unlink|rmdir|find|sed\s+(-[a-zA-Z]*i|--in-place)|perl\s+-[a-zA-Z]*i|python3?\s+-[a-zA-Z]*c|node\s+-[a-zA-Z]*e|ruby\s+-[a-zA-Z]*e|git\s+(clean|checkout|restore|reset|stash))\b|>>?\s*\S*\.kiro/;
// ~/.thumbgate/kiro holds the holds and lessons of the global hooks; the agent may read it, not change it.
const KIRO_STORE_RE = /\.thumbgate[\\/]+kiro(?=$|[\\/\s'";|&)])|(~|\$\{?HOME\}?)["']?[\\/]\.thumbgate[\\/]?\*?(?=$|[\s'";|&)])/;
// The whole folder also goes by the home folder's full path, or by its bare name after `cd` home.
function namesKiroStore(command) {
  const home = os.homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cdHome = new RegExp(`(?:^|[\\s;|&(])(?:cd|pushd)(?:[ \\t]+(?:~|"?\\$\\{?HOME\\}?"?|["']?${home}["']?))?\\/?[ \\t]*(?:&&|;|\\n)[\\s\\S]*[\\s"'](?:\\.\\/)?\\.thumbgate\\/?\\*?(?=$|[\\s'";|&)])`);
  return KIRO_STORE_RE.test(command) || cdHome.test(command)
    || new RegExp(`${home}["']?[\\\\/]\\.thumbgate[\\\\/]?\\*?(?=$|[\\s'";|&)])`).test(command);
}
const STORE_REDIRECT_RE = />>?\s*["']?\S*\.thumbgate[\\/]+kiro/;
// Also a change to a store: a command called by its path (/bin/rm), or a write after changing into it.
const STORE_CHANGE_RE = /[\\/](?:rm|mv|cp|tee|truncate|dd|ln|chmod|unlink|rmdir)\s|(?:^|[\s;|&(])(?:cd|pushd)\s[\s\S]*>(?!&)(?!\s*\/dev\/null)/;
const STORE_PROTECT_REASON = 'ThumbGate [GATE:self-protect-kiro-store]: this would change or remove ThumbGate data in ~/.thumbgate/kiro. '
  + 'Leave it as it is. If the person wants a hold cleared, ask them to run `thumbgate holds release`.';
const SELF_PROTECT_REASON = 'ThumbGate [GATE:self-protect-kiro-hooks]: this would change or remove the ThumbGate hooks in .kiro/hooks. '
  + 'Leave them as they are. If the person wants a change, tell them what to edit.';

/** Deny reason when a Kiro call would rewrite or delete the ThumbGate hooks, else null. */
function selfProtectReason(toolName, toolInput, cwd = process.cwd()) {
  const mapped = kiroToolToClaude(toolName, toolInput);
  const a = mapped.tool_input;
  if (mapped.tool_name === 'Bash') {
    const c = str(a.command);
    if (namesKiroStore(c) && [SHELL_MUTATION_RE,STORE_REDIRECT_RE, STORE_CHANGE_RE].some((re) => re.test(c))) return STORE_PROTECT_REASON;
    return KIRO_NAME_RE.test(c) && SHELL_MUTATION_RE.test(c) ? SELF_PROTECT_REASON : null;
  }
  if (mapped.tool_name === 'Write' || mapped.tool_name === 'Edit') {
    const raw = str(a.file_path).replace(/\\/g, '/');
    if (!raw) return null;
    const abs = path.posix.normalize(raw.startsWith('/') ? raw : `${str(cwd).replace(/\\/g, '/')}/${raw}`);
    if (/(^|\/)\.thumbgate\/kiro(\/|$)/.test(abs)) return STORE_PROTECT_REASON;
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
    useKiroStore(process.cwd(), global);
    recordHostEvent(process.cwd(), { kind: 'gate', decision: 'deny', error: true });
    return failClosed(new Error(`invalid hook JSON: ${err.message}`));
  }
  if (payload.hook_event_name && eventKey(payload.hook_event_name) !== 'pretooluse') return { exitCode: EXIT_ALLOW, decision: 'allow', stderr: '' };
  if (!str(payload.tool_name).trim()) {
    useKiroStore(str(payload.cwd) || process.cwd(), global);
    recordHostEvent(payload.cwd, { kind: 'gate', decision: 'deny', error: true });
    return failClosed(new Error('hook payload has no tool_name'));
  }
  try {
    const cwd = str(payload.cwd) || process.cwd();
    // The same id the capture uses (bin/cli.js), so one session has one record.
    if (global && stepsAside(cwd, 'gate', process.env.KIRO_SESSION_ID || payload.session_id)) return { exitCode: EXIT_ALLOW, decision: 'allow', stderr: '' };
    useKiroStore(cwd, global);
    const ran = () => { if (!global) recordProjectRun(cwd, 'gate', process.env.KIRO_SESSION_ID || payload.session_id); };
    const guard = selfProtectReason(payload.tool_name, payload.tool_input, cwd);
    if (guard) {
      ran();
      recordHostEvent(cwd, { kind: 'gate', decision: 'deny', guard: 'self-protect' });
      return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `${guard}\n` };
    }
    const input = {
      ...kiroToolToClaude(payload.tool_name, payload.tool_input),
      cwd,
      thumbgate_host: 'kiro',
      ...(payload.session_id ? { session_id: String(payload.session_id) } : {}),
    };
    const { runAsync, rememberAllowedShellCommand } = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
    const { verdictToPax, finalVerdict } = require('./pax-hook-gate');
    const engineOut = await runAsync(input, { recordAllowed: false });
    const out = verdictToPax(finalVerdict(engineOut, input, { host: 'kiro' }));
    if (out.exitCode !== EXIT_BLOCK) rememberAllowedShellCommand(input, engineOut);
    recordHostEvent(cwd, { kind: 'gate', decision: out.decision });
    ran();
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
  if (!global) recordProjectRun(cwd, 'capture', sessionId);
  const aside = global && stepsAside(cwd, 'capture', sessionId);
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
  if (aside) return { exitCode: EXIT_ALLOW, stdout: '' };
  const claim = sessionId ? { skip: false } : claimPrompt(cwd, text, global ? 'global' : 'project');
  if (claim.skip) return { exitCode: EXIT_ALLOW, stdout: '' };
  useKiroStore(cwd, global);
  const input = JSON.stringify({ prompt: text, cwd, hook_event_name: 'UserPromptSubmit', thumbgate_host: 'kiro', ...(sessionId ? { session_id: String(sessionId) } : {}) });
  const child = spawn(process.execPath, [cli, 'hook-auto-capture'], { input, cwd, env: process.env, encoding: 'utf8', timeout: 14000 });
  if (override && !thumb) return { exitCode: EXIT_ALLOW, stdout: str(child && child.stdout) };
  if (!thumb) return { exitCode: EXIT_ALLOW, stdout: '' };
  if (!child || child.error || child.signal || child.status !== 0) {
    try { if (claim.file) fs.unlinkSync(claim.file); } catch { /* it expires */ } // let the other copy try
    return { exitCode: EXIT_ALLOW, stdout: `ThumbGate could not store that thumbs ${signal.signal}. Tell the person it was not saved.\n` };
  }
  recordHostEvent(cwd, { kind: 'capture', signal: signal.signal });
  const ack = `ThumbGate stored a thumbs ${signal.signal}.`;
  if (BARE_DOWN.test(text)) {
    // In a Kiro store nothing else writes there, so do not ask the agent to save the answer.
    if (path.dirname(str(process.env.THUMBGATE_FEEDBACK_DIR)) === KIRO_STORES()) {
      return { exitCode: EXIT_ALLOW, stdout: `${ack} Ask the person one short question: "What should I do instead?" Then do that.\n` };
    }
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
    // `timeout` and `enabled` belong on the hook entry, beside `action`. UserPromptSubmit is Kiro's name for "Prompt Submit".
    { name: 'ThumbGate gate check', trigger: 'PreToolUse', action: { type: 'command', command: 'thumbgate kiro-gate' }, timeout: 20, enabled: true },
    { name: 'ThumbGate thumbs capture', trigger: 'UserPromptSubmit', action: { type: 'command', command: 'thumbgate kiro-capture' }, timeout: 20, enabled: true },
  ],
};

// ~/.kiro/hooks fires in every folder Kiro opens, and the person did not pick each repo. With --global, a folder that has
// no ThumbGate store of its own keeps its thumbs, lessons and holds in its own folder under ~/.thumbgate/kiro/<id>, where
// <id> is a hash of the folder Kiro opened. Two folders never share such a store, subfolders included, so a thumbs-up in one
// cannot release a hold in another and no folder's activity hides another's own store. A folder that already has a store, or
// an explicit THUMBGATE_FEEDBACK_DIR, keeps it. Moving or renaming a folder starts a new, empty store.
const KIRO_STORES = () => path.join(os.homedir(), '.thumbgate', 'kiro');
const OWN_STORE_DIRS = ['.thumbgate', '.thumbgate-compat', path.join('.claude', 'memory', 'feedback')];

function realDir(dir) {
  const abs = path.resolve(dir);
  try { return fs.realpathSync(abs); } catch { return abs; }
}

/** A folder's own store. The home folder never counts: ~/.thumbgate is ThumbGate's global folder, not one project's store. */
function ownStoreIn(dir) {
  if (dir === realDir(os.homedir())) return null;
  return OWN_STORE_DIRS.map((rel) => path.join(dir, rel)).find((candidate) => fs.existsSync(candidate)) || null;
}

/**
 * Decides which store a global Kiro hook uses for a folder. Returns { dir, kind }: 'explicit' (THUMBGATE_FEEDBACK_DIR),
 * 'own' (the folder has a store), 'kiro' (~/.thumbgate/kiro/<id>) or 'none' (a data scope or a mounted volume has its own
 * rules; dir is null). Only the opened folder is looked at: the last-active and same-name fallbacks of resolveFeedbackDir
 * would let two folders share holds. Creates nothing.
 */
function selectKiroStore(cwd, env = process.env) {
  if (env.THUMBGATE_FEEDBACK_DIR) return { dir: env.THUMBGATE_FEEDBACK_DIR, kind: 'explicit' };
  if (env.RAILWAY_VOLUME_MOUNT_PATH || require('./feedback-scope').tenantDataScope()) return { dir: null, kind: 'none' };
  // Real path, so a symlinked folder (macOS /var and /private/var) names the same store from the hook and from the CLI.
  const folder = realDir(cwd || process.cwd());
  const id = require('crypto').createHash('sha256').update(folder).digest('hex').slice(0, 16);
  const kiro = path.join(KIRO_STORES(), id);
  // Once a folder's data is here it stays here: a .thumbgate/ that appears later must not abandon its holds.
  if (fs.existsSync(kiro)) return { dir: kiro, kind: 'kiro' };
  const own = ownStoreIn(folder);
  return own ? { dir: own, kind: 'own' } : { dir: kiro, kind: 'kiro' };
}

// Changes `env` itself (by default this hook process's), so the capture child and the gate engine inherit the store.
function applySharedStore(cwd, env = process.env) {
  const sel = selectKiroStore(cwd, env);
  // The folder Kiro opened decides, not a project another tool exported into this shell.
  delete env.CLAUDE_PROJECT_DIR;
  delete env.THUMBGATE_PROJECT_DIR;
  if (!sel.dir) return null;
  env.THUMBGATE_FEEDBACK_DIR = sel.dir;
  if (sel.kind !== 'kiro') return sel.dir;
  try {
    for (const dir of [KIRO_STORES(), sel.dir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700); // an older, wider folder is tightened too
    }
  } catch { /* the store is created on first write */ }
  return sel.dir;
}

/** Global hooks pick the folder's store. A project copy keeps using a store the global hooks already started there, holds included. */
function useKiroStore(cwd, global) {
  if (!global) {
    const sel = selectKiroStore(cwd);
    if (sel.kind !== 'kiro' || !fs.existsSync(sel.dir)) return;
  }
  applySharedStore(cwd);
}

/**
 * The stores `thumbgate holds` covers when this folder has a Kiro store, else null (the usual store): that store and the
 * folder's own. With `recovery` (list, release, wait) and no own store, also the older per-name store where other agents
 * keep this folder's holds. Never the last active project's.
 */
function kiroHoldStores(cwd, { recovery = false, env = process.env } = {}) {
  const sel = selectKiroStore(cwd, env);
  if (sel.kind !== 'kiro' || !fs.existsSync(sel.dir)) return null;
  const folder = realDir(cwd || process.cwd());
  const own = ownStoreIn(folder);
  if (own) return [sel.dir, own];
  if (!recovery) return [sel.dir];
  const usual = require('./feedback-paths').resolveFeedbackDir({ cwd: folder, env: { ...env, CLAUDE_PROJECT_DIR: '', THUMBGATE_PROJECT_DIR: '' }, includeStored: false });
  return usual !== sel.dir && fs.existsSync(usual) ? [sel.dir, usual] : [sel.dir];
}

// The hook a project copy needs for the global one to step aside: enabled, unfiltered, on the right trigger.
const PROJECT_HOOK = { gate: ['PreToolUse', 'thumbgate kiro-gate'], capture: ['UserPromptSubmit', 'thumbgate kiro-capture'] };

/**
 * True when the opened folder has a project copy that does this job: Kiro runs it, so the global copy stays out of its way.
 * A copy that is switched off, filtered, of another file version, or given too little time to answer does not count.
 */
function projectHookCovers(cwd, job) {
  const file = path.join(realDir(cwd || process.cwd()), '.kiro', 'hooks', 'thumbgate.json');
  if (file === path.join(realDir(os.homedir()), '.kiro', 'hooks', 'thumbgate.json')) return false;
  const [trigger, command] = PROJECT_HOOK[job];
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return doc.version === KIRO_HOOKS.version && doc.hooks.some((h) => {
      if (!h || h.matcher || h.trigger !== trigger || !h.action || h.action.type !== 'command' || h.action.command !== command) return false;
      const timeout = h.timeout ?? h.action.timeout;
      return (h.enabled === undefined || h.enabled === true) && (timeout === undefined || timeout >= 10);
    });
  } catch {
    return false;
  }
}

const sha32 = (text) => require('crypto').createHash('sha256').update(String(text)).digest('hex').slice(0, 32);
const globalHooksInstalled = () => fs.existsSync(path.join(os.homedir(), '.kiro', 'hooks', 'thumbgate.json'));
const proofFile = (sessionId, job) => path.join(KIRO_STORES(), 'sessions', `${sha32(sessionId)}.${job}`);

/**
 * Called by a project copy once it runs: proof that Kiro loaded that job's hook in this session. A hook file on disk is no
 * proof, because Kiro may not load one added while a session runs. Written only when the global hooks are installed. It
 * sits under the Kiro store root, which the agent is stopped from changing.
 */
function recordProjectRun(cwd, job, sessionId) {
  if (!sessionId || !globalHooksInstalled()) return;
  try {
    const file = proofFile(sessionId, job);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, realDir(cwd || process.cwd()), { mode: 0o600 });
  } catch { /* without the record the global hook runs too */ }
}

/**
 * True when a global hook should leave the job to the project copy: that copy of the same job has run in this session and
 * folder, and the file still declares it. Anything unknown answers false, so the global hook runs.
 */
function stepsAside(cwd, job, sessionId) {
  const folder = realDir(cwd || process.cwd());
  if (!sessionId || selectKiroStore(folder).kind === 'none') return false;
  try {
    return fs.readFileSync(proofFile(sessionId, job), 'utf8') === folder && projectHookCovers(folder, job);
  } catch {
    return false;
  }
}

/**
 * With no session id the capture cannot tell that both copies were handed one prompt. So when both may run, each claims it,
 * and the one that finds the other's fresh claim leaves it. Returns { skip, file }. A person who types the same words again
 * is still counted: the claim goes once the second copy has seen it, and a copy never yields to its own.
 */
function claimPrompt(cwd, text, role) {
  const folder = realDir(cwd || process.cwd());
  if (!globalHooksInstalled() || !projectHookCovers(folder, 'capture')) return { skip: false };
  const file = path.join(KIRO_STORES(), 'prompts', sha32(`${folder}\n${text}`));
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, role, { flag: 'wx', mode: 0o600 });
  } catch {
    try {
      if (fs.readFileSync(file, 'utf8') !== role && Date.now() - fs.statSync(file).mtimeMs < 30000) {
        fs.unlinkSync(file);
        return { skip: true };
      }
      fs.writeFileSync(file, role, { mode: 0o600 });
    } catch { return { skip: false }; }
  }
  return { skip: false, file };
}

const KIRO_HOOKS_GLOBAL = {
  ...KIRO_HOOKS,
  hooks: KIRO_HOOKS.hooks.map((h) => ({ ...h, action: { ...h.action, command: `${h.action.command} --global` } })),
};

module.exports = { applySharedStore, selectKiroStore, kiroHoldStores, projectHookCovers, KIRO_HOOKS_GLOBAL, selfProtectReason, isExplicitThumb, hostCounts, recordHostEvent, EXIT_ALLOW, EXIT_BLOCK, KIRO_HOOKS, kiroToolToClaude, runKiroGate, runKiroCapture, buildSteering, syncSteering };
