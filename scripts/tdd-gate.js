#!/usr/bin/env node
'use strict';

/**
 * TDD Gate (`TG-13`) — Built-in "red before green" rule pack enforcement.
 * Opt-in via THUMBGATE_TDD_GATE, THUMBGATE_HARD_BLOCK_GATES, or installSkillPackRules('tdd-gate', { cwd }).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GATE_ID = 'tdd-gate';
const MAX_REPOS_PER_SESSION = 100;
const LOCK_BUDGET_MS = 50;
const STALE_LOCK_MS = 5000;
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const EDIT_TOOL_NAMES = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'writefile', 'edit_file', 'write_file', 'apply_patch']);
const CODE_EXT = 'js|mjs|cjs|ts|tsx|jsx|mts|cts|py|go|rs|java|kt|rb|php|c|cc|cpp|h|hpp|cs|swift|sh|bash|zsh|sql|vue|svelte|astro|scala|dart|ex|exs';
const CODE_EXT_RE = new RegExp(`\\.(?:${CODE_EXT})$`, 'i');
const TEST_FILE_SUFFIX_RE = new RegExp(`\\.(?:test|spec|e2e|integration)\\.(?:${CODE_EXT})$`, 'i');
const UNDERSCORE_TEST_RE = /_test\.(?:go|py|rs|rb|ts|tsx|js|jsx|mjs|cjs|exs)$/i;
const PYTHON_TEST_PREFIX_RE = /(?:^|\/)test_[^/]+\.py$/i;
const JVM_CS_TEST_RE = /(?:^|\/)[^/]+(?:Test|Tests|Spec)\.(?:java|kt|cs|swift)$/;
const ANY_DEPTH_TEST_DIR_RE = new RegExp(`(?:^|\\/)__tests__\\/.*\\.(?:${CODE_EXT})$`, 'i');
const TOP_LEVEL_TEST_DIR_RE = new RegExp(`^(?:(?:packages|apps|libs)\\/[^/]+\\/)?(?:tests?|spec|specs|e2e|integration)\\/.*\\.(?:${CODE_EXT})$`, 'i');

const NON_SOURCE_EXT_RE = /\.(?:md|mdx|txt|rst|adoc|json|yaml|yml|toml|ini|lock|snap|css|scss|less|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|pdf|ipynb)$/i;
const NON_SOURCE_DOC_DIR_EXT_RE = /\.(?:md|mdx|txt|rst|adoc|json|yaml|yml|toml|ini|png|jpg|jpeg|gif|svg|webp)$/i;
const NON_SOURCE_PREFIX_RE = /^(?:\.changeset|\.claude|\.cursor|\.thumbgate)\//i;
const NON_SOURCE_DOC_PREFIX_RE = /^(?:docs|\.github)\//i;
const NON_SOURCE_BASENAME_RE = /^(?:\.env(?:\..+)?|dockerfile(?:\..+)?|makefile|license(?:\..*)?|\.gitignore|\.npmignore|\.editorconfig|\.prettierrc(?:\..*)?|\.eslintrc(?:\..*)?)$/i;
const TOOL_CONFIG_EXT_RE = /\.(?:config|rc)\.(?:js|mjs|cjs|ts|mts|cts)$/i;
const KNOWN_TOOL_CONFIG_RE = /^(?:jest|vitest|playwright|cypress|eslint|prettier|babel|vite|webpack|rollup|tsup|tailwind|postcss|next|nuxt|astro|svelte|tsconfig|mocha|ava)\.(?:config|rc)\.(?:js|mjs|cjs|ts|mts|cts)$/i;
const NON_EXEC_FLAGS_RE = /(?:^|\s)(?:--help|-h|--version|-V|--no-run|--list-tests|--collect-only|--show-config|--dry-run)(?=$|\s)/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const RUNNER_PATTERNS = [
  /^(?:(?:npx|pnpx|bunx)\s+)?node\s+--test\b/,
  /^npm\s+(?:test|t|run\s+test(?::[\w:-]+)?)(?=$|\s)/,
  /^pnpm\s+(?:test|run\s+test(?::[\w:-]+)?)(?=$|\s)/,
  /^yarn\s+(?:test|run\s+test(?::[\w:-]+)?)(?=$|\s)/,
  /^bun\s+test(?=$|\s)/,
  /^(?:(?:npx|pnpx|bunx)\s+)?(?:vitest|jest|mocha|ava)(?=$|\s)/,
  /^(?:python3?|uv\s+run\s+python3?|poetry\s+run\s+python3?)\s+-m\s+(?:pytest|unittest)(?=$|\s)/,
  /^(?:uv\s+run\s+|poetry\s+run\s+)?pytest(?=$|\s)/,
  /^cargo\s+test(?=$|\s)/,
  /^go\s+test(?=$|\s)/,
  /^(?:bundle\s+exec\s+)?rspec(?=$|\s)/,
  /^(?:\.\/vendor\/bin\/)?phpunit(?=$|\s)/,
  /^(?:\.\/)?(?:mvn|gradle)w?\s+test(?=$|\s)/,
  /^dotnet\s+test(?=$|\s)/,
];

const STARTUP_ERROR_PATTERNS = [
  /^(?:ba|z|da|k)?sh:\s+.*?(?:command not found|No such file or directory|Not a directory|Permission denied)/im,
  /can't open file '.*No such file or directory/i,
  /Missing script:\s*["']?test["']?/i,
  /error Command ["']?test["']? not found/i,
  /Could not find\b/i,
  /ERROR:\s*file or directory not found/i,
];

const toPosix = (p) => String(p || '').replace(/\\/g, '/');
const expandHome = (p) => String(p || '').replace(/^~(?=\/|$)/, os.homedir() || '');
const markerPathForRoot = (repoRoot) => path.join(repoRoot, '.thumbgate', 'skill-packs', `${GATE_ID}.json`);

function canonicalPath(targetPath) {
  const abs = path.resolve(String(targetPath || '.'));
  try { return fs.realpathSync(abs); } catch {
    const suffix = [];
    for (let cur = abs; ;) {
      const parent = path.dirname(cur);
      suffix.unshift(path.basename(cur));
      if (parent === cur) return abs;
      cur = parent;
      try { return path.join(fs.realpathSync(cur), ...suffix); } catch { /* continue */ }
    }
  }
}

function isInsideDir(targetPath, dirPath) {
  const rel = path.relative(dirPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveRepoRoot(targetPath, cwd = process.cwd()) {
  const baseCwd = canonicalPath(cwd || process.cwd());
  const absTarget = targetPath ? canonicalPath(targetPath) : null;
  const startDir = absTarget ? path.dirname(absTarget) : baseCwd;
  let homeDir = '';
  try { homeDir = canonicalPath(os.homedir()); } catch { homeDir = ''; }
  let cur = startDir;
  for (let i = 0; i < 40; i += 1) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
      if (cur !== homeDir && fs.existsSync(markerPathForRoot(cur))) return cur;
    } catch { /* ignore */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (absTarget && isInsideDir(absTarget, baseCwd)) return baseCwd;
  return absTarget ? path.dirname(absTarget) : baseCwd;
}

function classifyTargetPath(filePath, repoRoot) {
  if (!filePath) return 'non-source';
  const realTarget = canonicalPath(filePath);
  const realRoot = canonicalPath(repoRoot || process.cwd());
  const insideRepo = isInsideDir(realTarget, realRoot);
  const rel = insideRepo ? toPosix(path.relative(realRoot, realTarget)) : toPosix(realTarget);
  const base = path.posix.basename(rel);
  if (NON_SOURCE_BASENAME_RE.test(base) || NON_SOURCE_EXT_RE.test(base)) return 'non-source';
  if (insideRepo && NON_SOURCE_PREFIX_RE.test(rel)) return 'non-source';
  if (insideRepo && NON_SOURCE_DOC_PREFIX_RE.test(rel) && NON_SOURCE_DOC_DIR_EXT_RE.test(base)) return 'non-source';
  if (TOOL_CONFIG_EXT_RE.test(base) && ((!rel.includes('/') && insideRepo) || KNOWN_TOOL_CONFIG_RE.test(base))) return 'non-source';
  if (TEST_FILE_SUFFIX_RE.test(base) || UNDERSCORE_TEST_RE.test(base) || PYTHON_TEST_PREFIX_RE.test(rel) || JVM_CS_TEST_RE.test(rel)) return 'test';
  if (insideRepo && (ANY_DEPTH_TEST_DIR_RE.test(rel) || TOP_LEVEL_TEST_DIR_RE.test(rel))) return 'test';
  return CODE_EXT_RE.test(base) ? 'source' : 'non-source';
}

function splitShellSegments(command) {
  const src = String(command || '');
  const segments = [];
  let buf = '', inSingle = false, inDouble = false, escaped = false, subshell = 0, backtick = false;
  const push = (op) => {
    const trimmed = buf.trim();
    if (trimmed) segments.push({ text: trimmed, opBefore: segments.length ? segments[segments.length - 1].opAfter : '', opAfter: op });
    else if (segments.length && op) segments[segments.length - 1].opAfter = op;
    buf = '';
  };
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i], next = src[i + 1];
    if (escaped) { buf += ch; escaped = false; continue; }
    if (!inSingle && ch === '\\') { buf += ch; escaped = true; continue; }
    if (!inDouble && !backtick && ch === "'") { inSingle = !inSingle; buf += ch; continue; }
    if (!inSingle && !backtick && ch === '"') { inDouble = !inDouble; buf += ch; continue; }
    if (!inSingle && ch === '`') { backtick = !backtick; buf += ch; continue; }
    if (!inSingle && ch === '$' && next === '(') { subshell += 1; buf += '$('; i += 1; continue; }
    if (!inSingle && subshell > 0) { if (ch === '(') subshell += 1; else if (ch === ')') subshell -= 1; buf += ch; continue; }
    if (!inSingle && !inDouble && !backtick && subshell === 0) {
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) { push(ch + next); i += 1; continue; }
      if (ch === ';' || ch === '|' || ch === '\n') { push(ch); continue; }
    }
    buf += ch;
  }
  const tail = buf.trim();
  if (tail) segments.push({ text: tail, opBefore: segments.length ? segments[segments.length - 1].opAfter : '', opAfter: '' });
  return segments;
}

function tokenizeSegment(seg) {
  const tokens = [];
  let cur = '', inSingle = false, inDouble = false, escaped = false, has = false;
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (escaped) { cur += ch; escaped = false; has = true; continue; }
    if (!inSingle && ch === '\\') { escaped = true; has = true; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; has = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; has = true; continue; }
    if (!inSingle && !inDouble && /\s/.test(ch)) { if (has) { tokens.push(cur); cur = ''; has = false; } continue; }
    cur += ch; has = true;
  }
  if (has) tokens.push(cur);
  return tokens;
}

function stripLeadingWrappers(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (ENV_ASSIGN_RE.test(t) || t === 'sudo' || t === 'command' || t === 'time' || t === 'nohup') { i += 1; continue; }
    if (t === 'env') {
      i += 1;
      while (i < tokens.length && (tokens[i] === '-i' || ENV_ASSIGN_RE.test(tokens[i]) || (tokens[i] === '-u' && i + 1 < tokens.length))) {
        i += tokens[i] === '-u' ? 2 : 1;
      }
      continue;
    }
    if (t === 'timeout' && i + 1 < tokens.length) { i += 2; continue; }
    break;
  }
  return tokens.slice(i);
}

function isSegmentTestRunner(segText) {
  const stripped = stripLeadingWrappers(tokenizeSegment(segText));
  if (!stripped.length) return { matched: false, dirArg: null, isCdOnly: false };
  if (stripped[0] === 'cd' || stripped[0] === 'pushd') return { matched: false, dirArg: stripped[1] || null, isCdOnly: true };
  let dirArg = null;
  let tokens = stripped;
  if (['npm', 'pnpm', 'yarn'].includes(stripped[0])) {
    tokens = [stripped[0]];
    for (let i = 1; i < stripped.length; i += 1) {
      const tok = stripped[i];
      const eq = tok.match(/^(--prefix|--dir|--cwd|-C)=(.+)$/);
      if (eq) { dirArg = eq[2]; continue; }
      if ((tok === '--prefix' || tok === '-C' || tok === '--dir' || tok === '--cwd') && i + 1 < stripped.length) { dirArg = stripped[++i]; continue; }
      tokens.push(tok);
    }
  }
  const normalized = tokens.join(' ');
  const matched = Boolean(normalized) && !NON_EXEC_FLAGS_RE.test(normalized) && RUNNER_PATTERNS.some((re) => re.test(normalized));
  return { matched, dirArg, isCdOnly: false };
}

const isTestRunnerCommand = (command) => typeof command === 'string' && splitShellSegments(command).some((s) => isSegmentTestRunner(s.text).matched);

function resolveBashRepoRoot(command, baseCwd = process.cwd()) {
  let effectiveCwd = canonicalPath(baseCwd || process.cwd());
  for (const seg of splitShellSegments(command)) {
    const info = isSegmentTestRunner(seg.text);
    if ((info.isCdOnly || info.matched) && info.dirArg) {
      const target = expandHome(info.dirArg);
      effectiveCwd = canonicalPath(path.isAbsolute(target) ? target : path.resolve(effectiveCwd, target));
    }
    if (info.matched) break;
  }
  return resolveRepoRoot(null, effectiveCwd);
}

function hasHardBlockOptIn(gateId, env = process.env) {
  return String(env.THUMBGATE_HARD_BLOCK_GATES || '').split(',').map((s) => s.trim()).filter(Boolean)
    .some((e) => (e.endsWith('*') ? gateId.startsWith(e.slice(0, -1)) : e === gateId));
}

function readRepoMarkerMode(repoRoot) {
  const marker = markerPathForRoot(repoRoot);
  if (!fs.existsSync(marker)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (parsed && parsed.enabled === false) return null;
    return parsed && parsed.mode === 'warn' ? 'warn' : 'block';
  } catch { return 'block'; }
}

function resolveTddMode({ repoRoot, env = process.env, gatesEngine = null } = {}) {
  const rawEnv = String(env.THUMBGATE_TDD_GATE || '').trim().toLowerCase();
  if (/^(0|false|off)$/.test(rawEnv)) return 'off';
  let mode = 'off', explicitBlock = false;
  if (/^(1|true|block|enforce)$/.test(rawEnv)) { mode = 'block'; explicitBlock = true; }
  else if (rawEnv === 'warn') mode = 'warn';
  else if (hasHardBlockOptIn(GATE_ID, env)) mode = 'block';
  else if (repoRoot) mode = readRepoMarkerMode(repoRoot) || 'off';
  if (mode === 'off') return 'off';
  if (mode === 'block' && !explicitBlock && gatesEngine && typeof gatesEngine.resolveGovernanceMode === 'function') {
    const gm = gatesEngine.resolveGovernanceMode(env);
    if (gm === 'simulation' || gm === 'batch') mode = 'warn';
  }
  if (mode === 'block' && gatesEngine && typeof gatesEngine.overriddenByOwner === 'function') {
    try { if (gatesEngine.overriddenByOwner(GATE_ID)) mode = 'warn'; } catch { /* ignore */ }
  }
  return mode;
}

function enableTddGate({ cwd, mode = 'block' } = {}) {
  if (mode !== 'block' && mode !== 'warn') throw new RangeError(`Invalid tdd-gate mode "${mode}": expected "block" or "warn".`);
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim())) throw new TypeError('cwd must be a non-empty string when provided.');
  const repoRoot = resolveRepoRoot(null, cwd === undefined ? process.cwd() : cwd);
  const markerPath = markerPathForRoot(repoRoot);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, JSON.stringify({ mode, enabled: true, updatedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
  return { enabled: true, mode, repoRoot, markerPath };
}

function disableTddGate({ cwd } = {}) {
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim())) throw new TypeError('cwd must be a non-empty string when provided.');
  const repoRoot = resolveRepoRoot(null, cwd === undefined ? process.cwd() : cwd);
  const markerPath = markerPathForRoot(repoRoot);
  try { if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath); } catch { /* ignore */ }
  return { enabled: false, mode: 'off', repoRoot, markerPath };
}

function resolveStateDir(env = process.env) {
  if (env.THUMBGATE_STATE_DIR) return env.THUMBGATE_STATE_DIR;
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, 'thumbgate');
  if (env.CODEX_SANDBOX) return path.join(os.tmpdir(), 'thumbgate');
  return path.join(env.HOME || os.homedir() || '/tmp', '.thumbgate');
}

function resolveTddStatePath(sessionId, env = process.env) {
  if (env.THUMBGATE_TDD_STATE_PATH) return path.resolve(env.THUMBGATE_TDD_STATE_PATH);
  const raw = String(sessionId || 'default');
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'session';
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return path.join(resolveStateDir(env), GATE_ID, `session-${safe}-${hash}.json`);
}

function readStateFile(statePath) {
  try {
    if (!fs.existsSync(statePath)) return { repos: {} };
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed.repos === 'object' && parsed.repos) return parsed;
  } catch { /* reset */ }
  return { repos: {} };
}

function updateStateLocked(sessionId, env, updater) {
  const statePath = resolveTddStatePath(sessionId, env);
  const lockPath = `${statePath}.lock`;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const deadline = Date.now() + LOCK_BUDGET_MS;
  let acquired = false;
  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
      fs.closeSync(fd); acquired = true; break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') break;
      try { if (Date.now() - fs.statSync(lockPath).mtimeMs > STALE_LOCK_MS) fs.unlinkSync(lockPath); } catch { /* ignore */ }
      try { Atomics.wait(LOCK_SLEEP_BUF, 0, 0, 4); } catch { /* ignore */ }
    }
  }
  if (!acquired) { try { process.stderr.write('[ThumbGate] tdd-gate state lock contention (>50ms); atomic rename fallback\n'); } catch { /* ignore */ } }
  try {
    const state = readStateFile(statePath);
    updater(state);
    const keys = Object.keys(state.repos);
    if (keys.length > MAX_REPOS_PER_SESSION) {
      keys.sort((a, b) => Number(state.repos[a]?.updatedAt || 0) - Number(state.repos[b]?.updatedAt || 0));
      for (const k of keys.slice(0, keys.length - MAX_REPOS_PER_SESSION)) delete state.repos[k];
    }
    const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpPath, statePath);
    if (!env.THUMBGATE_TDD_STATE_PATH) {
      const dir = path.dirname(statePath);
      try {
        for (const n of fs.readdirSync(dir).slice(0, 200)) {
          if (/^session-[^/]+\.json(?:\.lock)?$/.test(n)) {
            const fp = path.join(dir, n);
            if (Date.now() - fs.statSync(fp).mtimeMs > SESSION_TTL_MS) fs.unlinkSync(fp);
          }
        }
      } catch { /* ignore */ }
    }
  } finally {
    if (acquired) { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } }
  }
}

const getRepoProgress = (sessionId, repoRoot, env = process.env) => readStateFile(resolveTddStatePath(sessionId, env)).repos[canonicalPath(repoRoot)] || null;
const hasRecordedTest = (entry) => Boolean(entry && (Number(entry.testWrittenAt) > 0 || Number(entry.testRunAt) > 0));

function recordTddTestEdit({ sessionId, repoRoot, filePath, env = process.env } = {}) {
  if (!sessionId || !repoRoot) return;
  const realRoot = canonicalPath(repoRoot), now = Date.now();
  const rel = filePath ? toPosix(path.relative(realRoot, canonicalPath(filePath))) : '';
  updateStateLocked(sessionId, env, (s) => { s.repos[realRoot] = { ...(s.repos[realRoot] || {}), testWrittenAt: now, testFile: rel || s.repos[realRoot]?.testFile || '', updatedAt: now }; });
}

function recordTddTestRun({ sessionId, repoRoot, command, env = process.env } = {}) {
  if (!sessionId || !repoRoot) return;
  const realRoot = canonicalPath(repoRoot), now = Date.now();
  updateStateLocked(sessionId, env, (s) => { s.repos[realRoot] = { ...(s.repos[realRoot] || {}), testRunAt: now, testCommand: String(command || '').slice(0, 120), updatedAt: now }; });
}

const extractPathFromToolInput = (ti = {}) => ti.file_path || ti.path || ti.filePath || ti.target_path || ti.notebook_path || '';

function extractEditTargets(input = {}, patchedEditsFn = null) {
  const rawTool = String(input.tool_name || input.toolName || '').trim().toLowerCase();
  if (!EDIT_TOOL_NAMES.has(rawTool)) return [];
  let items;
  if (typeof patchedEditsFn === 'function') {
    items = patchedEditsFn(input);
  } else if (rawTool === 'apply_patch') {
    const ti = input.tool_input || input.toolInput || {};
    const patched = require('./harness-tool-names').applyPatchInput(ti, input.cwd);
    items = patched && Array.isArray(patched.sections)
      ? patched.sections.map((s) => ({ tool_name: 'Edit', tool_input: { file_path: s.file }, cwd: input.cwd }))
      : [input];
  } else {
    items = [input];
  }
  const targets = [];
  for (const item of items) {
    const itemTool = String(item.tool_name || item.toolName || rawTool).trim().toLowerCase();
    if (!EDIT_TOOL_NAMES.has(itemTool)) continue;
    const ti = item.tool_input || item.toolInput || {};
    if (itemTool === 'multiedit' && Array.isArray(ti.edits) && ti.edits.length > 0) {
      const outer = extractPathFromToolInput(ti);
      for (const sub of ti.edits) {
        const subPath = (sub && (sub.file_path || sub.path || sub.filePath || sub.target_path)) || outer;
        if (subPath) targets.push({ toolName: itemTool, filePath: String(subPath), cwd: item.cwd || input.cwd });
      }
      continue;
    }
    const fp = extractPathFromToolInput(ti);
    if (fp) targets.push({ toolName: itemTool, filePath: String(fp), cwd: item.cwd || input.cwd });
  }
  return targets;
}

function evaluateTddPreToolUse({ input = {}, edits = null, cwd = process.cwd(), sessionId, env = process.env, gatesEngine = null } = {}) {
  const targetList = Array.isArray(edits) ? edits : extractEditTargets(input);
  let warnFinding = null;
  for (const target of targetList) {
    const targetCwd = target.cwd || cwd;
    const absTarget = path.isAbsolute(target.filePath) ? target.filePath : path.resolve(targetCwd, target.filePath);
    const repoRoot = resolveRepoRoot(absTarget, targetCwd);
    const mode = resolveTddMode({ repoRoot, env, gatesEngine });
    if (mode === 'off' || classifyTargetPath(absTarget, repoRoot) !== 'source') continue;
    if (hasRecordedTest(getRepoProgress(sessionId, repoRoot, env))) continue;
    const rel = toPosix(path.relative(repoRoot, canonicalPath(absTarget)));
    const reason = `TDD gate (${GATE_ID}): write or run a test first (red before green) before editing source file "${rel}".`;
    if (mode === 'block') return { ok: false, mode: 'block', gate: GATE_ID, filePath: rel, repoRoot, reason };
    if (!warnFinding) warnFinding = { ok: false, mode: 'warn', gate: GATE_ID, filePath: rel, repoRoot, reason };
  }
  return warnFinding || { ok: true, mode: 'allow' };
}

function recordAllowedTestEdits(input = {}, finalJsonOutput, { patchedEdits = null, env = process.env } = {}) {
  let parsed;
  try { parsed = typeof finalJsonOutput === 'string' ? JSON.parse(finalJsonOutput) : finalJsonOutput; } catch { return; }
  const hso = parsed?.hookSpecificOutput || {};
  if (!parsed || parsed.decision === 'block' || hso.permissionDecision === 'deny' || hso.permissionDecision === 'ask') return;
  const targets = extractEditTargets(input, patchedEdits);
  if (!targets.length) return;
  const sessionId = require('./session-key').resolveSessionKey(input, { env });
  const baseCwd = input.cwd || process.cwd();
  for (const target of targets) {
    const targetCwd = target.cwd || baseCwd;
    const absTarget = path.isAbsolute(target.filePath) ? target.filePath : path.resolve(targetCwd, target.filePath);
    const repoRoot = resolveRepoRoot(absTarget, targetCwd);
    if (resolveTddMode({ repoRoot, env }) !== 'off' && classifyTargetPath(absTarget, repoRoot) === 'test') {
      recordTddTestEdit({ sessionId, repoRoot, filePath: absTarget, env });
    }
  }
}

function isPostToolFailureRejected(input, command) {
  const resp = (input?.tool_response && typeof input.tool_response === 'object') ? input.tool_response : {};
  if (Boolean(input.is_interrupt || resp.is_interrupt)) return true;
  const rawExit = input.exitCode ?? input.exit_code ?? resp.exitCode ?? resp.exit_code;
  const exitCode = rawExit !== undefined && rawExit !== null && rawExit !== '' ? Number(rawExit) : NaN;
  if (exitCode === 126 || exitCode === 127 || (exitCode === 4 && /\bpytest\b/i.test(command))) return true;
  const combined = [input.error, input.stderr, resp.stderr, resp.stdout, resp.error].filter((v) => typeof v === 'string' && v.trim()).join('\n');
  if (STARTUP_ERROR_PATTERNS.some((re) => re.test(combined))) return true;
  const segs = splitShellSegments(command);
  for (let i = 0; i < segs.length; i += 1) {
    if (isSegmentTestRunner(segs[i].text).matched) return i > 0 && segs[i].opBefore === '&&';
  }
  return false;
}

function recordTddToolResult(input = {}, { patchedEdits = null, env = process.env } = {}) {
  const rawTool = String(input.tool_name || input.toolName || '').trim();
  const resp = (input.tool_response && typeof input.tool_response === 'object') ? input.tool_response : {};
  const isFailure = String(input.hook_event_name || input.hookEventName || '') === 'PostToolUseFailure' || resp.is_error === true;
  const sessionId = require('./session-key').resolveSessionKey(input, { env });
  const baseCwd = input.cwd || process.cwd();
  if (/^(?:bash|shell)$/i.test(rawTool)) {
    const command = String((input.tool_input || input.toolInput || {}).command || '').trim();
    if (!command || !isTestRunnerCommand(command) || (isFailure && isPostToolFailureRejected(input, command))) return false;
    const repoRoot = resolveBashRepoRoot(command, baseCwd);
    if (resolveTddMode({ repoRoot, env }) === 'off') return false;
    recordTddTestRun({ sessionId, repoRoot, command, env });
    return true;
  }
  if (isFailure) return false;
  let recorded = false;
  for (const target of extractEditTargets(input, patchedEdits)) {
    const targetCwd = target.cwd || baseCwd;
    const absTarget = path.isAbsolute(target.filePath) ? target.filePath : path.resolve(targetCwd, target.filePath);
    const repoRoot = resolveRepoRoot(absTarget, targetCwd);
    if (resolveTddMode({ repoRoot, env }) !== 'off' && classifyTargetPath(absTarget, repoRoot) === 'test') {
      recordTddTestEdit({ sessionId, repoRoot, filePath: absTarget, env });
      recorded = true;
    }
  }
  return recorded;
}

module.exports = {
  GATE_ID, canonicalPath, resolveRepoRoot, resolveBashRepoRoot, classifyTargetPath, splitShellSegments,
  isTestRunnerCommand, extractEditTargets, resolveTddMode, enableTddGate, disableTddGate,
  resolveTddStatePath, getRepoProgress, recordTddTestEdit, recordTddTestRun,
  evaluateTddPreToolUse, recordAllowedTestEdits, recordTddToolResult,
};
