#!/usr/bin/env node
'use strict';

/**
 * TDD Gate (`TG-13`) — Built-in "red before green" rule pack enforcement.
 *
 * Opt-in via:
 *   - THUMBGATE_TDD_GATE=1|warn|0
 *   - THUMBGATE_HARD_BLOCK_GATES=tdd-gate (or tdd-*)
 *   - installSkillPackRules('tdd-gate', { cwd }) -> <repoRoot>/.thumbgate/skill-packs/tdd-gate.json
 *
 * Inactive by default so repositories that have not opted in see zero regressions.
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
const MAX_PRUNE_FILES = 200;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const EDIT_TOOL_NAMES = new Set([
  'edit', 'write', 'multiedit', 'notebookedit', 'writefile', 'edit_file', 'write_file', 'apply_patch',
]);

const CODE_EXT_LIST = 'js|mjs|cjs|ts|tsx|jsx|mts|cts|py|go|rs|java|kt|rb|php|c|cc|cpp|h|hpp|cs|swift|sh|bash|zsh|sql|vue|svelte|astro|scala|dart|ex|exs';
const CODE_EXT_RE = new RegExp(String.raw`\.` + `(?:${CODE_EXT_LIST})$`, 'i');
const TEST_FILE_SUFFIX_RE = new RegExp(String.raw`\.(?:test|spec|e2e|integration)\.(?:${CODE_EXT_LIST})$`, 'i');
const UNDERSCORE_TEST_RE = /_test\.(?:go|py|rs|rb|ts|tsx|js|jsx|mjs|cjs|exs)$/i;
const PYTHON_TEST_PREFIX_RE = /(?:^|\/)test_[^/]+\.py$/i;
const JVM_CS_TEST_RE = /(?:^|\/)[^/]+(?:Test|Tests|Spec)\.(?:java|kt|cs|swift)$/;
const ANY_DEPTH_TEST_DIR_RE = new RegExp(String.raw`(?:^|\/)__tests__\/.*\.` + `(?:${CODE_EXT_LIST})$`, 'i');
const TOP_LEVEL_TEST_DIR_RE = new RegExp(
  String.raw`^(?:(?:packages|apps|libs)\/[^/]+\/)?(?:tests?|spec|specs|e2e|integration)\/.*\.` + `(?:${CODE_EXT_LIST})$`,
  'i',
);

const NON_SOURCE_EXT_RE = /\.(?:md|mdx|txt|rst|adoc|json|yaml|yml|toml|ini|lock|snap|css|scss|less|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|pdf|ipynb)$/i;
const NON_SOURCE_DOC_DIR_EXT_RE = /\.(?:md|mdx|txt|rst|adoc|json|yaml|yml|toml|ini|png|jpg|jpeg|gif|svg|webp)$/i;
const NON_SOURCE_PREFIX_RE = /^(?:\.changeset|\.claude|\.cursor|\.thumbgate)\//i;
const NON_SOURCE_DOC_PREFIX_RE = /^(?:docs|\.github)\//i;
const NON_SOURCE_BASENAME_RE = /^(?:\.env(?:\..+)?|dockerfile(?:\..+)?|makefile|license(?:\..*)?|\.gitignore|\.npmignore|\.editorconfig|\.prettierrc(?:\..*)?|\.eslintrc(?:\..*)?)$/i;
const TOOL_CONFIG_EXT_RE = /\.(?:config|rc)\.(?:js|mjs|cjs|ts|mts|cts)$/i;
const KNOWN_TOOL_CONFIG_PREFIX_RE = /^(?:jest|vitest|playwright|cypress|eslint|prettier|babel|vite|webpack|rollup|tsup|tailwind|postcss|next|nuxt|astro|svelte|tsconfig|mocha|ava)\.(?:config|rc)\.(?:js|mjs|cjs|ts|mts|cts)$/i;

const NON_EXEC_FLAGS_RE = /(?:^|\s)(?:--help|-h|--version|-V|--no-run|--list-tests|--collect-only|--show-config|--dry-run)(?=$|\s)/;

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
  /^(?:\.\/)?mvnw?\s+test(?=$|\s)/,
  /^(?:\.\/)?gradlew?\s+test(?=$|\s)/,
  /^dotnet\s+test(?=$|\s)/,
];

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function canonicalPath(targetPath) {
  const abs = path.resolve(String(targetPath || '.'));
  try {
    return fs.realpathSync(abs);
  } catch {
    const suffix = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      suffix.unshift(path.basename(cur));
      if (parent === cur) return abs;
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...suffix);
      } catch {
        // continue walking up until an existing ancestor is found
      }
    }
  }
}

function markerPathForRoot(repoRoot) {
  return path.join(repoRoot, '.thumbgate', 'skill-packs', `${GATE_ID}.json`);
}

function isInsideDir(targetPath, dirPath) {
  const rel = path.relative(dirPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Walk upward from targetPath (or cwd) looking ONLY for `.git` or
 * `<dir>/.thumbgate/skill-packs/tdd-gate.json` (never bare `.thumbgate/`, and
 * excluding `$HOME/.thumbgate/skill-packs/tdd-gate.json`). Non-git workspaces
 * fall back to canonical `cwd` when targetPath sits inside `cwd`.
 */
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
    } catch { /* ignore stat failure */ }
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

  if (NON_SOURCE_BASENAME_RE.test(base)) return 'non-source';
  if (NON_SOURCE_PREFIX_RE.test(rel)) return 'non-source';
  if (NON_SOURCE_DOC_PREFIX_RE.test(rel) && NON_SOURCE_DOC_DIR_EXT_RE.test(base)) return 'non-source';
  if (NON_SOURCE_EXT_RE.test(base)) return 'non-source';
  if (TOOL_CONFIG_EXT_RE.test(base) && ((!rel.includes('/') && insideRepo) || KNOWN_TOOL_CONFIG_PREFIX_RE.test(base))) {
    return 'non-source';
  }

  if (
    TEST_FILE_SUFFIX_RE.test(base)
    || UNDERSCORE_TEST_RE.test(base)
    || PYTHON_TEST_PREFIX_RE.test(rel)
    || JVM_CS_TEST_RE.test(rel)
  ) {
    return 'test';
  }

  if (insideRepo && (ANY_DEPTH_TEST_DIR_RE.test(rel) || TOP_LEVEL_TEST_DIR_RE.test(rel))) {
    return 'test';
  }

  if (CODE_EXT_RE.test(base)) return 'source';
  return 'non-source';
}

/**
 * Quote- and escape-aware shell segment splitter.
 * Preserves `'...'`, `"..."`, `\` escapes outside `'...'`, and `$(...)`/backtick depth
 * so operators inside quoted arguments never split into fake segments.
 */
function splitShellSegments(command) {
  const src = String(command || '');
  const segments = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let subshellDepth = 0;
  let inBacktick = false;

  const pushSegment = (op) => {
    const trimmed = buf.trim();
    if (trimmed) segments.push({ text: trimmed, opBefore: segments.length === 0 ? '' : segments[segments.length - 1].opAfter, opAfter: op });
    else if (segments.length > 0 && op) segments[segments.length - 1].opAfter = op;
    buf = '';
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (!inSingle && ch === '\\') {
      buf += ch;
      escaped = true;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") {
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (!inSingle && !inBacktick && ch === '"') {
      inDouble = !inDouble;
      buf += ch;
      continue;
    }
    if (!inSingle && ch === '`') {
      inBacktick = !inBacktick;
      buf += ch;
      continue;
    }
    if (!inSingle && ch === '$' && next === '(') {
      subshellDepth += 1;
      buf += '$(';
      i += 1;
      continue;
    }
    if (!inSingle && subshellDepth > 0) {
      if (ch === '(') subshellDepth += 1;
      else if (ch === ')') subshellDepth -= 1;
      buf += ch;
      continue;
    }

    if (!inSingle && !inDouble && !inBacktick && subshellDepth === 0) {
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        pushSegment(ch + next);
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '\n') {
        pushSegment(ch);
        continue;
      }
    }
    buf += ch;
  }

  const tail = buf.trim();
  if (tail) {
    const opBefore = segments.length > 0 ? segments[segments.length - 1].opAfter : '';
    segments.push({ text: tail, opBefore, opAfter: '' });
  }
  return segments;
}

function tokenizeSegment(seg) {
  const tokens = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hadToken = false;

  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      hadToken = true;
      continue;
    }
    if (!inSingle && ch === '\\') {
      escaped = true;
      hadToken = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      hadToken = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      hadToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hadToken) {
        tokens.push(cur);
        cur = '';
        hadToken = false;
      }
      continue;
    }
    cur += ch;
    hadToken = true;
  }
  if (hadToken) tokens.push(cur);
  return tokens;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function stripLeadingWrappers(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (ENV_ASSIGN_RE.test(tok)) {
      i += 1;
      continue;
    }
    if (tok === 'sudo' || tok === 'command' || tok === 'time' || tok === 'nohup') {
      i += 1;
      continue;
    }
    if (tok === 'env') {
      i += 1;
      while (i < tokens.length) {
        const sub = tokens[i];
        if (sub === '-i' || ENV_ASSIGN_RE.test(sub)) {
          i += 1;
          continue;
        }
        if (sub === '-u' && i + 1 < tokens.length) {
          i += 2;
          continue;
        }
        break;
      }
      continue;
    }
    if (tok === 'timeout' && i + 1 < tokens.length) {
      i += 2;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

/**
 * Extract package-manager directory flags (--prefix, -C, --dir, --cwd)
 * placed between npm/pnpm/yarn and the subcommand.
 */
function stripPackageManagerDirFlags(tokens) {
  if (!tokens.length) return { tokens, dirArg: null };
  const cmd = tokens[0];
  if (!['npm', 'pnpm', 'yarn'].includes(cmd)) return { tokens, dirArg: null };

  const out = [cmd];
  let dirArg = null;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const eqMatch = tok.match(/^(--prefix|--dir|--cwd|-C)=(.+)$/);
    if (eqMatch) {
      dirArg = eqMatch[2];
      continue;
    }
    if ((tok === '--prefix' || tok === '-C' || tok === '--dir' || tok === '--cwd') && i + 1 < tokens.length) {
      dirArg = tokens[i + 1];
      i += 1;
      continue;
    }
    out.push(tok);
  }
  return { tokens: out, dirArg };
}

function isSegmentTestRunner(segText) {
  const rawTokens = tokenizeSegment(segText);
  if (!rawTokens.length) return { matched: false, dirArg: null, isCdOnly: false };
  const stripped = stripLeadingWrappers(rawTokens);
  if (!stripped.length) return { matched: false, dirArg: null, isCdOnly: false };
  if (stripped[0] === 'cd' || stripped[0] === 'pushd') {
    return { matched: false, dirArg: stripped[1] || null, isCdOnly: true };
  }
  const { tokens, dirArg } = stripPackageManagerDirFlags(stripped);
  const normalized = tokens.join(' ');
  if (!normalized || NON_EXEC_FLAGS_RE.test(normalized)) {
    return { matched: false, dirArg, isCdOnly: false };
  }
  const matched = RUNNER_PATTERNS.some((re) => re.test(normalized));
  return { matched, dirArg, isCdOnly: false };
}

function isTestRunnerCommand(command) {
  if (!command || typeof command !== 'string') return false;
  const segments = splitShellSegments(command);
  return segments.some((seg) => isSegmentTestRunner(seg.text).matched);
}

function expandHome(p) {
  return String(p || '').replace(/^~(?=\/|$)/, os.homedir() || '');
}

function resolveBashRepoRoot(command, baseCwd = process.cwd()) {
  let effectiveCwd = canonicalPath(baseCwd || process.cwd());
  const segments = splitShellSegments(command);
  for (const seg of segments) {
    const info = isSegmentTestRunner(seg.text);
    if (info.isCdOnly && info.dirArg) {
      const target = expandHome(info.dirArg);
      effectiveCwd = canonicalPath(path.isAbsolute(target) ? target : path.resolve(effectiveCwd, target));
      continue;
    }
    if (info.matched) {
      if (info.dirArg) {
        const target = expandHome(info.dirArg);
        effectiveCwd = canonicalPath(path.isAbsolute(target) ? target : path.resolve(effectiveCwd, target));
      }
      break;
    }
  }
  return resolveRepoRoot(null, effectiveCwd);
}

function hasHardBlockOptIn(gateId, env = process.env) {
  const raw = String(env.THUMBGATE_HARD_BLOCK_GATES || '');
  return raw.split(',').map((s) => s.trim()).filter(Boolean)
    .some((entry) => (entry.endsWith('*') ? gateId.startsWith(entry.slice(0, -1)) : entry === gateId));
}

function readRepoMarkerMode(repoRoot) {
  const marker = markerPathForRoot(repoRoot);
  if (!fs.existsSync(marker)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (parsed && parsed.enabled === false) return null;
    if (parsed && parsed.mode === 'warn') return 'warn';
    return 'block';
  } catch {
    // Malformed marker fails closed to block
    return 'block';
  }
}

function resolveTddMode({ repoRoot, env = process.env, gatesEngine = null } = {}) {
  const rawEnv = String(env.THUMBGATE_TDD_GATE || '').trim().toLowerCase();
  if (/^(0|false|off)$/.test(rawEnv)) return 'off';

  let mode = 'off';
  let explicitBlock = false;
  if (/^(1|true|block|enforce)$/.test(rawEnv)) {
    mode = 'block';
    explicitBlock = true;
  } else if (rawEnv === 'warn') {
    mode = 'warn';
  } else if (hasHardBlockOptIn(GATE_ID, env)) {
    mode = 'block';
  } else if (repoRoot) {
    const markerMode = readRepoMarkerMode(repoRoot);
    if (markerMode) mode = markerMode;
  }

  if (mode === 'off') return 'off';

  if (mode === 'block' && !explicitBlock && gatesEngine && typeof gatesEngine.resolveGovernanceMode === 'function') {
    const govMode = gatesEngine.resolveGovernanceMode(env);
    if (govMode === 'simulation' || govMode === 'batch') mode = 'warn';
  }

  if (mode === 'block' && gatesEngine && typeof gatesEngine.overriddenByOwner === 'function') {
    try {
      if (gatesEngine.overriddenByOwner(GATE_ID)) mode = 'warn';
    } catch { /* ignore override read failure */ }
  }

  return mode;
}

function validateMode(mode) {
  if (mode !== 'block' && mode !== 'warn') {
    throw new RangeError(`Invalid tdd-gate mode "${mode}": expected "block" or "warn".`);
  }
}

function validateCwdArg(cwd) {
  if (cwd === undefined) return process.cwd();
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new TypeError('cwd must be a non-empty string when provided.');
  }
  return cwd;
}

function enableTddGate({ cwd, mode = 'block' } = {}) {
  validateMode(mode);
  const validatedCwd = validateCwdArg(cwd);
  const repoRoot = resolveRepoRoot(null, validatedCwd);
  const markerPath = markerPathForRoot(repoRoot);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  const payload = { mode, enabled: true, updatedAt: new Date().toISOString() };
  fs.writeFileSync(markerPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return { enabled: true, mode, repoRoot, markerPath };
}

function disableTddGate({ cwd } = {}) {
  const validatedCwd = validateCwdArg(cwd);
  const repoRoot = resolveRepoRoot(null, validatedCwd);
  const markerPath = markerPathForRoot(repoRoot);
  try {
    if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath);
  } catch { /* ignore */ }
  return { enabled: false, mode: 'off', repoRoot, markerPath };
}

function resolveStateDir(env = process.env) {
  if (env.THUMBGATE_STATE_DIR) return env.THUMBGATE_STATE_DIR;
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, 'thumbgate');
  if (env.CODEX_SANDBOX) return path.join(os.tmpdir(), 'thumbgate');
  return path.join(env.HOME || os.homedir() || '/tmp', '.thumbgate');
}

function sessionFilename(sessionId) {
  const raw = String(sessionId || 'default');
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'session';
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `session-${safe}-${hash}.json`;
}

function resolveTddStatePath(sessionId, env = process.env) {
  if (env.THUMBGATE_TDD_STATE_PATH) return path.resolve(env.THUMBGATE_TDD_STATE_PATH);
  return path.join(resolveStateDir(env), GATE_ID, sessionFilename(sessionId));
}

function readStateFile(statePath) {
  try {
    if (!fs.existsSync(statePath)) return { repos: {} };
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.repos && typeof parsed.repos === 'object') {
      return parsed;
    }
  } catch { /* corrupted state resets cleanly */ }
  return { repos: {} };
}

function pruneOldSessionFiles(dir, nowMs) {
  try {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir).slice(0, MAX_PRUNE_FILES);
    for (const name of entries) {
      if (!/^session-[^/]+\.json(?:\.lock)?$/.test(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (nowMs - st.mtimeMs > SESSION_TTL_MS) fs.unlinkSync(full);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function writeAtomicJson(statePath, data) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, statePath);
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
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') break;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) fs.unlinkSync(lockPath);
      } catch { /* lock released concurrently */ }
      try { Atomics.wait(LOCK_SLEEP_BUF, 0, 0, 4); } catch { /* ignore */ }
    }
  }

  if (!acquired) {
    try { process.stderr.write(`[ThumbGate] tdd-gate state lock contention (>50ms); using atomic rename fallback\n`); } catch { /* ignore */ }
  }

  try {
    const state = readStateFile(statePath);
    updater(state);
    const keys = Object.keys(state.repos);
    if (keys.length > MAX_REPOS_PER_SESSION) {
      keys.sort((a, b) => Number(state.repos[a]?.updatedAt || 0) - Number(state.repos[b]?.updatedAt || 0));
      for (const k of keys.slice(0, keys.length - MAX_REPOS_PER_SESSION)) {
        delete state.repos[k];
      }
    }
    writeAtomicJson(statePath, state);
    if (!env.THUMBGATE_TDD_STATE_PATH) {
      pruneOldSessionFiles(path.dirname(statePath), Date.now());
    }
  } finally {
    if (acquired) {
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }
}

function getRepoProgress(sessionId, repoRoot, env = process.env) {
  const statePath = resolveTddStatePath(sessionId, env);
  const state = readStateFile(statePath);
  const key = canonicalPath(repoRoot);
  return state.repos[key] || null;
}

function hasRecordedTest(entry) {
  return Boolean(entry && (Number(entry.testWrittenAt) > 0 || Number(entry.testRunAt) > 0));
}

function recordTddTestEdit({ sessionId, repoRoot, filePath, env = process.env } = {}) {
  if (!sessionId || !repoRoot) return;
  const realRoot = canonicalPath(repoRoot);
  const now = Date.now();
  const rel = filePath ? toPosix(path.relative(realRoot, canonicalPath(filePath))) : '';
  updateStateLocked(sessionId, env, (state) => {
    const prev = state.repos[realRoot] || {};
    state.repos[realRoot] = {
      ...prev,
      testWrittenAt: now,
      testFile: rel || prev.testFile || '',
      updatedAt: now,
    };
  });
}

function recordTddTestRun({ sessionId, repoRoot, command, env = process.env } = {}) {
  if (!sessionId || !repoRoot) return;
  const realRoot = canonicalPath(repoRoot);
  const now = Date.now();
  updateStateLocked(sessionId, env, (state) => {
    const prev = state.repos[realRoot] || {};
    state.repos[realRoot] = {
      ...prev,
      testRunAt: now,
      testCommand: String(command || '').slice(0, 120),
      updatedAt: now,
    };
  });
}

function canonicalEditToolName(rawName) {
  const name = String(rawName || '').trim().toLowerCase();
  return EDIT_TOOL_NAMES.has(name) ? name : null;
}

function extractPathFromToolInput(toolInput = {}) {
  return toolInput.file_path || toolInput.path || toolInput.filePath || toolInput.target_path || toolInput.notebook_path || '';
}

/**
 * Expand edit targets strictly for recognized edit tools (`apply_patch`,
 * `MultiEdit.edits[]`, `Edit`, `Write`, `NotebookEdit`, etc.).
 * Returns [] for non-edit tools (`Read`, `Bash`, etc.).
 */
function extractEditTargets(input = {}, patchedEditsFn = null) {
  const rawTool = input.tool_name || input.toolName || '';
  const canonicalTool = canonicalEditToolName(rawTool);
  if (!canonicalTool) return [];

  const expanded = typeof patchedEditsFn === 'function' ? patchedEditsFn(input) : [input];
  const targets = [];
  for (const item of expanded) {
    const itemTool = canonicalEditToolName(item.tool_name || item.toolName || rawTool);
    if (!itemTool) continue;
    const ti = item.tool_input || item.toolInput || {};
    if (itemTool === 'multiedit' && Array.isArray(ti.edits) && ti.edits.length > 0) {
      const outerPath = extractPathFromToolInput(ti);
      for (const sub of ti.edits) {
        const subPath = (sub && (sub.file_path || sub.path || sub.filePath || sub.target_path)) || outerPath;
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
  if (targetList.length === 0) return { ok: true, mode: 'off' };

  let warnFinding = null;
  for (const target of targetList) {
    const targetCwd = target.cwd || cwd;
    const absTarget = path.isAbsolute(target.filePath) ? target.filePath : path.resolve(targetCwd, target.filePath);
    const repoRoot = resolveRepoRoot(absTarget, targetCwd);
    const mode = resolveTddMode({ repoRoot, env, gatesEngine });
    if (mode === 'off') continue;

    const kind = classifyTargetPath(absTarget, repoRoot);
    if (kind !== 'source') continue;

    const progress = getRepoProgress(sessionId, repoRoot, env);
    if (hasRecordedTest(progress)) continue;

    const rel = toPosix(path.relative(repoRoot, canonicalPath(absTarget)));
    const reason = `TDD gate (${GATE_ID}): write or run a test first (red before green) before editing source file "${rel}".`;
    if (mode === 'block') {
      return { ok: false, mode: 'block', gate: GATE_ID, filePath: rel, repoRoot, reason };
    }
    if (!warnFinding) {
      warnFinding = { ok: false, mode: 'warn', gate: GATE_ID, filePath: rel, repoRoot, reason };
    }
  }

  return warnFinding || { ok: true, mode: 'allow' };
}

function recordAllowedTestEdits(input = {}, finalJsonOutput, { patchedEdits = null, env = process.env } = {}) {
  let parsed;
  try {
    parsed = typeof finalJsonOutput === 'string' ? JSON.parse(finalJsonOutput) : finalJsonOutput;
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object') return;
  const hso = parsed.hookSpecificOutput || {};
  if (parsed.decision === 'block' || hso.permissionDecision === 'deny' || hso.permissionDecision === 'ask') {
    return;
  }

  const targets = extractEditTargets(input, patchedEdits);
  if (targets.length === 0) return;

  const sessionId = require('./session-key').resolveSessionKey(input, { env });
  const baseCwd = input.cwd || process.cwd();
  for (const target of targets) {
    const targetCwd = target.cwd || baseCwd;
    const absTarget = path.isAbsolute(target.filePath) ? target.filePath : path.resolve(targetCwd, target.filePath);
    const repoRoot = resolveRepoRoot(absTarget, targetCwd);
    if (resolveTddMode({ repoRoot, env }) === 'off') continue;
    if (classifyTargetPath(absTarget, repoRoot) === 'test') {
      recordTddTestEdit({ sessionId, repoRoot, filePath: absTarget, env });
    }
  }
}

const STARTUP_ERROR_PATTERNS = [
  /^(?:ba|z|da|k)?sh:\s+.*?(?:command not found|No such file or directory|Not a directory|Permission denied)/im,
  /can't open file '.*No such file or directory/i,
  /Missing script:\s*["']?test["']?/i,
  /error Command ["']?test["']? not found/i,
  /Could not find\b/i,
  /ERROR:\s*file or directory not found/i,
];

function isPostToolFailureRejected(input, command) {
  const resp = (input && input.tool_response && typeof input.tool_response === 'object') ? input.tool_response : {};
  if (Boolean(input.is_interrupt || resp.is_interrupt)) return true;

  const rawExit = input.exitCode ?? input.exit_code ?? resp.exitCode ?? resp.exit_code;
  const exitCode = rawExit !== undefined && rawExit !== null && rawExit !== '' ? Number(rawExit) : NaN;
  if (exitCode === 126 || exitCode === 127) return true;
  if (exitCode === 4 && /\bpytest\b/i.test(command)) return true;

  const combinedText = [input.error, input.stderr, resp.stderr, resp.stdout, resp.error]
    .filter((v) => typeof v === 'string' && v.trim())
    .join('\n');
  if (STARTUP_ERROR_PATTERNS.some((re) => re.test(combinedText))) return true;

  // Reject chained && failures where any prior segment (including cd <dir> && ...) could have aborted before the runner
  const segments = splitShellSegments(command);
  for (let i = 0; i < segments.length; i += 1) {
    if (isSegmentTestRunner(segments[i].text).matched) {
      if (i > 0 && segments[i].opBefore === '&&') return true;
      break;
    }
  }
  return false;
}

function recordTddToolResult(input = {}, { patchedEdits = null, env = process.env } = {}) {
  const rawTool = String(input.tool_name || input.toolName || '').trim();
  const hookEvent = String(input.hook_event_name || input.hookEventName || '');
  const resp = (input.tool_response && typeof input.tool_response === 'object') ? input.tool_response : {};
  const isFailure = hookEvent === 'PostToolUseFailure' || resp.is_error === true;
  const sessionId = require('./session-key').resolveSessionKey(input, { env });
  const baseCwd = input.cwd || process.cwd();

  if (/^(?:bash|shell)$/i.test(rawTool)) {
    const ti = input.tool_input || input.toolInput || {};
    const command = String(ti.command || '').trim();
    if (!command || !isTestRunnerCommand(command)) return false;
    if (isFailure && isPostToolFailureRejected(input, command)) return false;

    const repoRoot = resolveBashRepoRoot(command, baseCwd);
    if (resolveTddMode({ repoRoot, env }) === 'off') return false;
    recordTddTestRun({ sessionId, repoRoot, command, env });
    return true;
  }

  // Edit tools: reject failed edits; on PostToolUse record idempotently
  if (isFailure) return false;
  const targets = extractEditTargets(input, patchedEdits);
  if (targets.length === 0) return false;

  let recorded = false;
  for (const target of targets) {
    const targetCwd = target.cwd || baseCwd;
    const absTarget = path.isAbsolute(target.filePath) ? target.filePath : path.resolve(targetCwd, target.filePath);
    const repoRoot = resolveRepoRoot(absTarget, targetCwd);
    if (resolveTddMode({ repoRoot, env }) === 'off') continue;
    if (classifyTargetPath(absTarget, repoRoot) === 'test') {
      recordTddTestEdit({ sessionId, repoRoot, filePath: absTarget, env });
      recorded = true;
    }
  }
  return recorded;
}

module.exports = {
  GATE_ID,
  canonicalPath,
  resolveRepoRoot,
  resolveBashRepoRoot,
  classifyTargetPath,
  splitShellSegments,
  isTestRunnerCommand,
  extractEditTargets,
  resolveTddMode,
  enableTddGate,
  disableTddGate,
  resolveTddStatePath,
  getRepoProgress,
  recordTddTestEdit,
  recordTddTestRun,
  evaluateTddPreToolUse,
  recordAllowedTestEdits,
  recordTddToolResult,
};
