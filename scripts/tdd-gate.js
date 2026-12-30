#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const harnessTools = require('./harness-tool-names');

const GATE_ID = 'tdd-gate', MAX_REPOS = 100, MAX_SESSIONS = 100, MAX_PENDING = 20;
const LOCK_BUDGET_MS = 50, STALE_LOCK_MS = 5000, SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const EDIT_TOOL_NAMES = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'writefile', 'apply_patch']);
const CODE_EXT = 'js|mjs|cjs|ts|tsx|jsx|mts|cts|py|go|rs|java|kt|rb|php|c|cc|cpp|h|hpp|cs|swift|sh|bash|zsh|sql|vue|svelte|astro|scala|dart|ex|exs';
const CODE_EXT_RE = new RegExp(`\\.(?:${CODE_EXT})$`, 'i');
const TEST_FILE_SUFFIX_RE = new RegExp(`\\.(?:test|spec|e2e|integration)\\.(?:${CODE_EXT})$`, 'i');
const UNDERSCORE_TEST_RE = /_test\.(?:go|py|rs|rb|ts|tsx|js|jsx|mjs|cjs|exs)$/i;
const PYTHON_TEST_PREFIX_RE = /(?:^|\/)test_[^/]+\.py$/i;
const JVM_CS_TEST_RE = /(?:^|\/)[^/]+(?:Test|Tests|Spec)\.(?:java|kt|cs|swift)$/;
const ANY_DEPTH_TEST_DIR_RE = new RegExp(`(?:^|\\/)(?:(?:__tests__|src\\/(?:test|androidTest))\\/.*\\.(?:${CODE_EXT})|tests\\/.*\\.rs)$`, 'i');
const TOP_LEVEL_TEST_DIR_RE = new RegExp(`^(?:(?:packages|apps|libs|crates|services|modules)\\/[^/]+\\/)?(?:tests?|spec|specs|e2e|integration)\\/.*\\.(?:${CODE_EXT})$`, 'i');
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
  /^npm\s+(?:test|t|run\s+test(?::[\w:-]+)?)(?=$|\s)/,
  /^(?:pnpm|yarn)\s+(?:test|run\s+test(?::[\w:-]+)?)(?=$|\s)/, /^bun\s+test(?=$|\s)/,
  /^(?:(?:npx|pnpx|bunx)\s+)?(?:vitest|jest|mocha|ava)(?=$|\s)/,
  /^(?:python3?|uv\s+run\s+python3?|poetry\s+run\s+python3?)\s+-m\s+(?:pytest|unittest)(?=$|\s)/,
  /^(?:uv\s+run\s+|poetry\s+run\s+)?pytest(?=$|\s)/, /^(?:cargo|go|dotnet)\s+test(?=$|\s)/,
  /^(?:bundle\s+exec\s+)?rspec(?=$|\s)/, /^(?:\.\/vendor\/bin\/)?phpunit(?=$|\s)/, /^(?:\.\/)?(?:mvn|gradle)w?\s+test(?=$|\s)/,
];
const STARTUP_ERROR_PATTERNS = [
  /^(?:\/[^\s:]*\/)?(?:ba|z|da|k)?sh:\s+.*?(?:(?:command )?not found|No such file or directory|Not a directory|Permission denied)/im,
  /^(?:(?:ba|z|da|k)?sh:\s+)?(?:cd|pushd):\s+.*?(?:No such file or directory|Not a directory|Permission denied|can't cd to)/im,
  /can't open file '.*No such file or directory/i, /Missing script:\s*["']?test["']?/i,
  /error Command ["']?test["']? not found/i, /^(?:Error:\s+)?Could not find\s+['"][^'"]+['"]\s*$/im, /^ERROR:\s*file or directory not found/im,
];
const TEST_RUNNER_EVIDENCE_RE = /(?:AssertionError|AssertionFailed|not ok \d+|--- FAIL:|test result: FAILED|^[×✗✖]\s|\b(?:FAIL|FAILED)\s+\S|\btests?\s+failed\b|\b\d+\s+(?:failing|failed|passed)\b|^\s*#\s*(?:fail|pass|tests)\s+\d+|short test summary info|FAILURES!|\bRan \d+ tests?\b)/im;

const toPosix = (p) => String(p || '').replace(/\\/g, '/');
const expandHome = (p) => String(p || '').replace(/^~(?=\/|$)/, os.homedir() || '');
const markerPathForRoot = (repoRoot) => path.join(repoRoot, '.thumbgate', 'skill-packs', `${GATE_ID}.json`);
const isInsideDir = (targetPath, dirPath) => { const rel = path.relative(dirPath, targetPath); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
const resolveCallCwd = (raw, fb) => { const b = (typeof fb === 'string' && fb.trim()) ? fb : process.cwd(); if (typeof raw !== 'string' || !raw.trim()) return b; const t = expandHome(raw.trim()); return path.isAbsolute(t) ? t : path.resolve(b, t); };
const NODE_VAL_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--env-file-if-exists', '--input-type', '--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination', '--test-concurrency', '--test-shard', '--test-timeout']);
const extractPathFromToolInput = (ti = {}) => ti.file_path || ti.path || ti.filePath || ti.target_path || ti.target_file || ti.notebook_path || '';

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

function resolveRepoRoot(targetPath, cwd = process.cwd()) {
  const baseCwd = canonicalPath(cwd || process.cwd()), absTarget = targetPath ? canonicalPath(targetPath) : null;
  let homeDir = '';
  try { homeDir = canonicalPath(os.homedir()); } catch { homeDir = ''; }
  let cur = absTarget ? path.dirname(absTarget) : baseCwd;
  for (let i = 0; i < 40; i += 1) {
    try { if (fs.existsSync(path.join(cur, '.git')) || (cur !== homeDir && fs.existsSync(markerPathForRoot(cur)))) return cur; } catch { /* ignore */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return (absTarget && isInsideDir(absTarget, baseCwd)) ? baseCwd : (absTarget ? path.dirname(absTarget) : baseCwd);
}

function classifyTargetPath(filePath, repoRoot) {
  if (!filePath) return 'non-source';
  const realTarget = canonicalPath(filePath), realRoot = canonicalPath(repoRoot || process.cwd()), insideRepo = isInsideDir(realTarget, realRoot);
  const rel = insideRepo ? toPosix(path.relative(realRoot, realTarget)) : toPosix(realTarget), base = path.posix.basename(rel);
  if (NON_SOURCE_BASENAME_RE.test(base) || NON_SOURCE_EXT_RE.test(base) || (insideRepo && NON_SOURCE_PREFIX_RE.test(rel))) return 'non-source';
  if (insideRepo && NON_SOURCE_DOC_PREFIX_RE.test(rel) && NON_SOURCE_DOC_DIR_EXT_RE.test(base)) return 'non-source';
  if (TOOL_CONFIG_EXT_RE.test(base) && ((!rel.includes('/') && insideRepo) || KNOWN_TOOL_CONFIG_RE.test(base))) return 'non-source';
  if (TEST_FILE_SUFFIX_RE.test(base) || UNDERSCORE_TEST_RE.test(base) || PYTHON_TEST_PREFIX_RE.test(rel) || JVM_CS_TEST_RE.test(rel)) return 'test';
  if (insideRepo && (ANY_DEPTH_TEST_DIR_RE.test(rel) || TOP_LEVEL_TEST_DIR_RE.test(rel))) return 'test';
  return CODE_EXT_RE.test(base) ? 'source' : 'non-source';
}

function splitShellSegments(command) {
  const src = String(command || ''), segments = [];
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
      if (ch === '#' && (!buf || /[\s;&|(\n]$/.test(buf))) { while (i + 1 < src.length && src[i + 1] !== '\n') i += 1; continue; }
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
      while (i < tokens.length && (tokens[i] === '-i' || ENV_ASSIGN_RE.test(tokens[i]) || (tokens[i] === '-u' && i + 1 < tokens.length))) i += tokens[i] === '-u' ? 2 : 1;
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
  if (stripped[0] === 'cd' || stripped[0] === 'pushd') { let k = 1; while (k < stripped.length && /^-(?:[LPen@]+|-)$/.test(stripped[k])) { const f = stripped[k++]; if (f === '--') break; } return { matched: false, dirArg: stripped[k] || null, isCdOnly: true }; }
  let dirArg = null, tokens = stripped;
  if (['npm', 'pnpm', 'yarn'].includes(stripped[0])) {
    tokens = [stripped[0]];
    for (let i = 1; i < stripped.length; i += 1) {
      const tok = stripped[i];
      if (tok === '--') { tokens.push(...stripped.slice(i)); break; }
      const eq = tok.match(/^(--prefix|--dir|--cwd|-C)=(.+)$/);
      if (eq) { dirArg = eq[2]; continue; }
      if ((tok === '--prefix' || tok === '-C' || tok === '--dir' || tok === '--cwd') && i + 1 < stripped.length) { dirArg = stripped[++i]; continue; }
      tokens.push(tok);
    }
  }
  const normalized = tokens.join(' ');
  const isNodeTest = (() => {
    let j = (tokens[0] === 'npx' || tokens[0] === 'pnpx' || tokens[0] === 'bunx') ? 1 : 0, ok = false;
    if (tokens[j] !== 'node') return false;
    for (j += 1; j < tokens.length; j += 1) {
      const t = tokens[j];
      if (t === '--' || !t.startsWith('-')) break;
      if (t === '-e' || t === '--eval' || t === '-p' || t === '--print') return false;
      if (t === '--test') ok = true; else if (NODE_VAL_FLAGS.has(t)) j += 1;
    }
    return ok;
  })();
  return { matched: Boolean(normalized) && !NON_EXEC_FLAGS_RE.test(normalized) && (isNodeTest || RUNNER_PATTERNS.some((re) => re.test(normalized))), dirArg, isCdOnly: false };
}

const isTestRunnerCommand = (command) => typeof command === 'string' && splitShellSegments(command).some((s) => isSegmentTestRunner(s.text).matched);

function resolveBashRepoRoot(command, baseCwd = process.cwd(), targetIndex = -1) {
  let effectiveCwd = canonicalPath(baseCwd || process.cwd());
  const segs = splitShellSegments(command);
  for (let i = 0; i < segs.length; i += 1) {
    const info = isSegmentTestRunner(segs[i].text);
    if (info.isCdOnly && info.dirArg) { const t = expandHome(info.dirArg); effectiveCwd = canonicalPath(path.isAbsolute(t) ? t : path.resolve(effectiveCwd, t)); }
    if ((targetIndex >= 0 && i === targetIndex) || (targetIndex < 0 && info.matched)) {
      if (info.matched && info.dirArg) { const t = expandHome(info.dirArg); return resolveRepoRoot(null, canonicalPath(path.isAbsolute(t) ? t : path.resolve(effectiveCwd, t))); }
      break;
    }
  }
  return resolveRepoRoot(null, effectiveCwd);
}

function readRepoMarkerMode(repoRoot) {
  const marker = markerPathForRoot(repoRoot);
  if (!fs.existsSync(marker)) return null;
  try { const p = JSON.parse(fs.readFileSync(marker, 'utf8')); return p?.enabled === false ? null : (p?.mode === 'warn' ? 'warn' : 'block'); }
  catch { return 'block'; }
}

function resolveTddMode({ repoRoot, env = process.env, gatesEngine = null } = {}) {
  const rawEnv = String(env.THUMBGATE_TDD_GATE || '').trim().toLowerCase();
  if (/^(0|false|off)$/.test(rawEnv)) return 'off';
  const hasHardOptIn = String(env.THUMBGATE_HARD_BLOCK_GATES || '').split(',').map((s) => s.trim()).filter(Boolean)
    .some((e) => (e.endsWith('*') ? GATE_ID.startsWith(e.slice(0, -1)) : e === GATE_ID));
  let mode = 'off', explicitBlock = false;
  if (/^(1|true|block|enforce)$/.test(rawEnv)) { mode = 'block'; explicitBlock = true; }
  else if (rawEnv === 'warn') mode = 'warn';
  else if (hasHardOptIn) mode = 'block';
  else if (repoRoot) mode = readRepoMarkerMode(repoRoot) || 'off';
  if (mode === 'off') return 'off';
  if (mode === 'block' && !explicitBlock && gatesEngine?.resolveGovernanceMode && ['simulation', 'batch'].includes(gatesEngine.resolveGovernanceMode(env))) mode = 'warn';
  if (mode === 'block' && gatesEngine?.overriddenByOwner) { try { if (gatesEngine.overriddenByOwner(GATE_ID)) mode = 'warn'; } catch { /* ignore */ } }
  return mode;
}

function enableTddGate({ cwd, mode = 'block' } = {}) {
  if (mode !== 'block' && mode !== 'warn') throw new RangeError(`Invalid tdd-gate mode "${mode}": expected "block" or "warn".`);
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim())) throw new TypeError('cwd must be a non-empty string when provided.');
  const repoRoot = resolveRepoRoot(null, cwd === undefined ? process.cwd() : cwd), markerPath = markerPathForRoot(repoRoot);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, JSON.stringify({ mode, enabled: true, updatedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
  return { enabled: true, mode, repoRoot, markerPath };
}

function disableTddGate({ cwd } = {}) {
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim())) throw new TypeError('cwd must be a non-empty string when provided.');
  const repoRoot = resolveRepoRoot(null, cwd === undefined ? process.cwd() : cwd), markerPath = markerPathForRoot(repoRoot);
  try { fs.unlinkSync(markerPath); } catch (err) { if (err && err.code !== 'ENOENT') throw err; }
  return { enabled: false, mode: 'off', repoRoot, markerPath };
}

function resolveTddStatePath(sessionId, env = process.env) {
  if (env.THUMBGATE_TDD_STATE_PATH) return path.resolve(env.THUMBGATE_TDD_STATE_PATH);
  const stateDir = env.THUMBGATE_STATE_DIR || (env.XDG_STATE_HOME ? path.join(env.XDG_STATE_HOME, 'thumbgate') : null)
    || (env.CODEX_SANDBOX ? path.join(os.tmpdir(), 'thumbgate') : path.join(env.HOME || os.homedir() || '/tmp', '.thumbgate'));
  const raw = String(sessionId || 'default'), mapped = raw.replace(/[^A-Za-z0-9._-]+/g, '_');
  let lo = 0, hi = mapped.length; while (lo < hi && mapped[lo] === '_') lo += 1; while (hi > lo && mapped[hi - 1] === '_') hi -= 1;
  const safe = mapped.slice(lo, hi).slice(0, 40) || 'session';
  return path.join(stateDir, GATE_ID, `session-${safe}-${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12)}.json`);
}

function readStateFile(statePath) {
  try {
    if (fs.existsSync(statePath)) {
      const p = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (p && typeof p === 'object') return { repos: (p.repos && typeof p.repos === 'object') ? p.repos : {}, sessions: (p.sessions && typeof p.sessions === 'object') ? p.sessions : {} };
    }
  } catch { /* reset */ }
  return { repos: {}, sessions: {} };
}

function pruneMap(obj, limit) {
  const keys = Object.keys(obj);
  if (keys.length <= limit) return;
  keys.sort((a, b) => Number(obj[a]?.updatedAt || 0) - Number(obj[b]?.updatedAt || 0));
  for (const k of keys.slice(0, keys.length - limit)) delete obj[k];
}

function updateStateLocked(sessionId, env, updater) {
  const custom = Boolean(env.THUMBGATE_TDD_STATE_PATH), sKey = String(sessionId || 'default');
  const statePath = resolveTddStatePath(sessionId, env), lockPath = `${statePath}.lock`, dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!custom) { try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ } }
  const deadline = Date.now() + LOCK_BUDGET_MS;
  let acquired = false;
  while (Date.now() <= deadline) {
    try { fs.closeSync(fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)); acquired = true; break; }
    catch (err) {
      if (err && err.code !== 'EEXIST') break;
      try { if (Date.now() - fs.statSync(lockPath).mtimeMs > STALE_LOCK_MS) fs.unlinkSync(lockPath); } catch { /* ignore */ }
      try { Atomics.wait(LOCK_SLEEP_BUF, 0, 0, 4); } catch { /* ignore */ }
    }
  }
  if (!acquired) { try { process.stderr.write('[ThumbGate] tdd-gate state lock contention (>50ms); skipping write\n'); } catch { /* ignore */ } return; }
  try {
    const state = readStateFile(statePath);
    if (custom) {
      const slot = (state.sessions[sKey] && typeof state.sessions[sKey] === 'object') ? state.sessions[sKey] : { repos: {}, updatedAt: 0 };
      slot.repos = (slot.repos && typeof slot.repos === 'object') ? slot.repos : {};
      updater(slot.repos); slot.updatedAt = Date.now(); pruneMap(slot.repos, MAX_REPOS);
      state.sessions[sKey] = slot; pruneMap(state.sessions, MAX_SESSIONS);
    } else { updater(state.repos); pruneMap(state.repos, MAX_REPOS); }
    const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmpPath, JSON.stringify(custom ? { sessions: state.sessions } : { repos: state.repos }, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmpPath, 0o600); } catch { /* ignore */ }
    fs.renameSync(tmpPath, statePath);
    if (!custom) {
      try {
        for (const n of fs.readdirSync(dir).slice(0, 200)) {
          if (/^session-[^/]+\.json(?:\.lock)?$/.test(n)) { const fp = path.join(dir, n); if (Date.now() - fs.statSync(fp).mtimeMs > SESSION_TTL_MS) fs.unlinkSync(fp); }
        }
      } catch { /* ignore */ }
    }
  } finally { if (acquired) { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } } }
}

function fileSignature(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return null;
    return st.size > 1048576 ? `${st.size}:${st.mtimeMs}` : `${st.size}:${crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')}`;
  } catch { return null; }
}

function getRepoProgress(sessionId, repoRoot, env = process.env) {
  const st = readStateFile(resolveTddStatePath(sessionId, env));
  const repos = env.THUMBGATE_TDD_STATE_PATH ? (st.sessions?.[String(sessionId || 'default')]?.repos || {}) : st.repos;
  return repos[canonicalPath(repoRoot)] || null;
}

const hasConfirmedTest = (e) => Boolean(e && (Number(e.testWrittenAt) > 0 || Number(e.testRunAt) > 0));
const hasVerifiedPendingEdit = (e) => Array.isArray(e?.pendingTestEdits)
  && e.pendingTestEdits.some((p) => { if (!p?.path) return false; const cur = fileSignature(p.path); return cur !== null && cur !== p.beforeSig; });

function recordTddTestEdit({ sessionId, repoRoot, filePath, env = process.env } = {}) {
  if (!sessionId || !repoRoot) return;
  const realRoot = canonicalPath(repoRoot), now = Date.now(), rel = filePath ? toPosix(path.relative(realRoot, canonicalPath(filePath))) : '';
  updateStateLocked(sessionId, env, (repos) => {
    const next = { ...(repos[realRoot] || {}), testWrittenAt: now, testFile: rel || repos[realRoot]?.testFile || '', updatedAt: now };
    delete next.pendingTestEdits; repos[realRoot] = next;
  });
}

function recordPendingTestEdit({ sessionId, repoRoot, filePath, env = process.env } = {}) {
  if (!sessionId || !repoRoot || !filePath) return;
  const realRoot = canonicalPath(repoRoot), abs = canonicalPath(filePath), beforeSig = fileSignature(abs), now = Date.now();
  updateStateLocked(sessionId, env, (repos) => {
    const prev = repos[realRoot] || {};
    if (hasConfirmedTest(prev)) return;
    if (hasVerifiedPendingEdit(prev)) { const next = { ...prev, testWrittenAt: now, testFile: toPosix(path.relative(realRoot, abs)), updatedAt: now }; delete next.pendingTestEdits; repos[realRoot] = next; return; }
    const existing = Array.isArray(prev.pendingTestEdits) ? prev.pendingTestEdits : [], prior = existing.find((p) => p && p.path === abs);
    repos[realRoot] = { ...prev, pendingTestEdits: [...existing.filter((p) => p && p.path !== abs), { path: abs, beforeSig: prior ? prior.beforeSig : beforeSig }].slice(-MAX_PENDING), updatedAt: now };
  });
}

function recordTddTestRun({ sessionId, repoRoot, env = process.env } = {}) {
  if (!sessionId || !repoRoot) return;
  const realRoot = canonicalPath(repoRoot), now = Date.now();
  updateStateLocked(sessionId, env, (repos) => { const next = { ...(repos[realRoot] || {}), testRunAt: now, updatedAt: now }; delete next.pendingTestEdits; repos[realRoot] = next; });
}

function extractEditTargets(input = {}, patchedEditsFn = null) {
  const rawTool = harnessTools.canonicalizeToolName(input.tool_name || input.toolName || '').trim().toLowerCase();
  if (!EDIT_TOOL_NAMES.has(rawTool)) return [];
  const baseTi = harnessTools.canonicalizeToolInput(input.tool_input || input.toolInput || {});
  const callCwd = resolveCallCwd(baseTi.cwd, input.cwd);
  const items = typeof patchedEditsFn === 'function' ? patchedEditsFn(input)
    : (rawTool === 'apply_patch' ? ((p) => (p?.sections ? p.sections.map((s) => ({ tool_name: 'Edit', tool_input: { file_path: s.file }, cwd: callCwd })) : [input]))(harnessTools.applyPatchInput(baseTi, callCwd)) : [input]);
  const targets = [];
  for (const item of items) {
    const itemTool = harnessTools.canonicalizeToolName(item.tool_name || item.toolName || rawTool).trim().toLowerCase();
    if (!EDIT_TOOL_NAMES.has(itemTool)) continue;
    const ti = harnessTools.canonicalizeToolInput(item.tool_input || item.toolInput || {});
    const itemCwd = resolveCallCwd(ti.cwd, item.cwd || callCwd);
    if (itemTool === 'multiedit' && Array.isArray(ti.edits) && ti.edits.length > 0) {
      const outer = extractPathFromToolInput(ti);
      for (const sub of ti.edits) { const p = extractPathFromToolInput(harnessTools.canonicalizeToolInput(sub || {})) || outer; if (p) targets.push({ toolName: itemTool, filePath: String(p), cwd: itemCwd }); }
      continue;
    }
    const fp = extractPathFromToolInput(ti);
    if (fp) targets.push({ toolName: itemTool, filePath: String(fp), cwd: itemCwd });
  }
  return targets;
}

function evaluateTddPreToolUse({ input = {}, edits = null, cwd = process.cwd(), sessionId, env = process.env, gatesEngine = null } = {}) {
  let warnFinding = null;
  for (const target of (Array.isArray(edits) ? edits : extractEditTargets(input))) {
    const targetCwd = target.cwd || cwd, absTarget = path.isAbsolute(target.filePath) ? target.filePath : path.resolve(targetCwd, target.filePath);
    const repoRoot = resolveRepoRoot(absTarget, targetCwd), mode = resolveTddMode({ repoRoot, env, gatesEngine });
    if (mode === 'off' || classifyTargetPath(absTarget, repoRoot) !== 'source') continue;
    const entry = getRepoProgress(sessionId, repoRoot, env);
    if (hasConfirmedTest(entry)) continue;
    if (hasVerifiedPendingEdit(entry)) { recordTddTestEdit({ sessionId, repoRoot, env }); continue; }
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
  const sessionId = require('./session-key').resolveSessionKey(input, { env }), baseCwd = input.cwd || process.cwd();
  for (const t of targets) {
    const tCwd = t.cwd || baseCwd, abs = path.isAbsolute(t.filePath) ? t.filePath : path.resolve(tCwd, t.filePath), root = resolveRepoRoot(abs, tCwd);
    if (resolveTddMode({ repoRoot: root, env }) === 'off' || classifyTargetPath(abs, root) !== 'test' || hasConfirmedTest(getRepoProgress(sessionId, root, env))) continue;
    recordPendingTestEdit({ sessionId, repoRoot: root, filePath: abs, env });
  }
}

function extractExitCode(input, resp) {
  for (const obj of [input, resp]) {
    if (!obj || typeof obj !== 'object') continue;
    for (const k of ['exitCode', 'exit_code', 'returnCode', 'code']) {
      if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '' && Number.isFinite(Number(obj[k]))) return Number(obj[k]);
    }
  }
  return NaN;
}

function findProvenRunnerIndices(input, resp, command, isFailure, exitCode) {
  if (Boolean(input.is_interrupt || resp.is_interrupt || resp.interrupted)) return [];
  if (isFailure && (exitCode === 126 || exitCode === 127 || (exitCode === 4 && /\bpytest\b/i.test(command)))) return [];
  const rawStr = typeof input.tool_response === 'string' ? input.tool_response : (typeof resp === 'string' ? resp : '');
  const out = [input.error, input.stderr, input.stdout, resp.stderr, resp.stdout, resp.error, rawStr].filter((v) => typeof v === 'string' && v.trim()).join('\n');
  const errOut = [input.error, input.stderr, resp.stderr, resp.error].filter((v) => typeof v === 'string' && v.trim()).join('\n');
  const segs = splitShellSegments(command), hasEvidence = TEST_RUNNER_EVIDENCE_RE.test(out), hits = [];
  if (!hasEvidence && STARTUP_ERROR_PATTERNS.some((re) => re.test(out))) return [];
  const failToks = [...(isFailure ? out : errOut).matchAll(/(?:Could not find|can't open file)\s+['"]([^'"]+)['"]|(?:\/[^\s:]*\/)?(?:ba|z|da|k)?sh:\s+(?:(?:line )?\d+:\s+)?([^\s:]+):\s+(?:command )?not found/gi)].map((m) => m[1] || m[2]).filter(Boolean);
  for (let i = 0; i < segs.length; i += 1) {
    if (!isSegmentTestRunner(segs[i].text).matched || failToks.some((t) => segs[i].text.includes(t))) continue;
    const op = segs[i].opBefore;
    if (op === '||') { if ((!isFailure && hasEvidence) || (isFailure && (!segs.slice(i).some((s) => s.opAfter === ';' || s.opAfter === '\n') || hasEvidence))) hits.push(i); continue; }
    if (op === '&&') {
      if (!isFailure) { if (!segs.slice(i).some((s) => s.opAfter === ';' || s.opAfter === '\n' || s.opAfter === '||') || hasEvidence) hits.push(i); continue; }
      let j = i; while (j > 0 && segs[j].opBefore === '&&') j -= 1;
      if (segs.slice(j, i).every((s) => isSegmentTestRunner(s.text).isCdOnly) || (hits.length === 0 && hasEvidence)) hits.push(i);
      continue;
    }
    hits.push(i);
  }
  return hits;
}

function recordTddToolResult(input = {}, { patchedEdits = null, env = process.env } = {}) {
  const rawTool = harnessTools.canonicalizeToolName(input.tool_name || input.toolName || '').trim();
  const ti = harnessTools.canonicalizeToolInput(input.tool_input || input.toolInput || {});
  const resp = (input.tool_response && typeof input.tool_response === 'object') ? input.tool_response : {};
  const exitCode = extractExitCode(input, resp);
  const isFailure = String(input.hook_event_name || input.hookEventName || '') === 'PostToolUseFailure' || resp.is_error === true
    || (typeof input.error === 'string' && Boolean(input.error.trim())) || (Number.isFinite(exitCode) && exitCode !== 0);
  const sessionId = require('./session-key').resolveSessionKey(input, { env }), baseCwd = resolveCallCwd(ti.cwd, input.cwd);
  if (/^bash$/i.test(rawTool)) {
    const command = String(ti.command || '').trim();
    const idxs = command ? findProvenRunnerIndices(input, resp, command, isFailure, exitCode) : [];
    let recorded = false;
    for (const root of new Set(idxs.map((idx) => resolveBashRepoRoot(command, baseCwd, idx)))) {
      if (resolveTddMode({ repoRoot: root, env }) === 'off') continue;
      recordTddTestRun({ sessionId, repoRoot: root, env }); recorded = true;
    }
    return recorded;
  }
  if (isFailure) return false;
  let recorded = false;
  for (const t of extractEditTargets(input, patchedEdits)) {
    const tCwd = t.cwd || baseCwd, abs = path.isAbsolute(t.filePath) ? t.filePath : path.resolve(tCwd, t.filePath), root = resolveRepoRoot(abs, tCwd);
    if (resolveTddMode({ repoRoot: root, env }) === 'off' || classifyTargetPath(abs, root) !== 'test' || hasConfirmedTest(getRepoProgress(sessionId, root, env))) continue;
    recordTddTestEdit({ sessionId, repoRoot: root, filePath: abs, env }); recorded = true;
  }
  return recorded;
}

module.exports = {
  GATE_ID, canonicalPath, resolveRepoRoot, resolveBashRepoRoot, classifyTargetPath, splitShellSegments,
  isTestRunnerCommand, extractEditTargets, resolveTddMode, enableTddGate, disableTddGate,
  resolveTddStatePath, recordTddTestEdit, recordTddTestRun, evaluateTddPreToolUse, recordAllowedTestEdits, recordTddToolResult,
};
