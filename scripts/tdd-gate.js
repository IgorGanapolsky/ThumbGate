'use strict';

/**
 * TDD gate (Red before Green) — opt-in PreToolUse + PostToolUse / PostToolUseFailure
 * discipline hook gate. Blocks edits to production source files in a git repo until
 * the current project session records at least one test-file write/edit or test run
 * within `windowMinutes` (default 120).
 *
 * Fail-open on internal I/O errors; tamper attempts on gate runtime/config paths
 * emit [GATE:self-protect-tdd-gate] unconditionally.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadConfig: loadDisciplineConfig } = require('./reply-discipline-gates');
const { canonicalizeToolCall } = require('./harness-tool-names');
const {
  resolveLocalProject,
  resolveGitToplevelFast,
  outsideAnyRepo,
} = require('./project-identity');
const { withJsonStore, withFileLedgerLock } = require('./file-ledger-lock');
const adminOverride = require('./admin-override');

const GATE_ID = 'tdd-gate';
const SELF_PROTECT_GATE_ID = 'self-protect-tdd-gate';
const DEFAULTS = { windowMinutes: 120, mode: 'block' };
const MAX_LEDGER_ENTRIES = 10;
const GC_MAX_CANDIDATES = 20;
const GC_MIN_AGE_MINUTES = 1440;
const RETRY_BUSY_DELAYS_MS = [100, 100];
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

const CODE_TEST_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx|py|go|rs|rb|java|kt|kts|swift|cs|c|cpp|cc|cxx|h|hpp|php|scala|ex|exs|dart|sh|bats|ipynb)$/i;
const SOURCE_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx|vue|svelte|astro|py|go|rs|rb|java|kt|kts|swift|cs|c|cpp|cc|cxx|h|hpp|php|scala|ex|exs|dart|sh|ipynb)$/i;
const CONTROL_FLOW_KEYWORDS = new Set([
  'if', 'then', 'elif', 'else', 'fi',
  'for', 'while', 'until', 'do', 'done',
  'case', 'esac',
]);

const GLOBAL_PROTECTED_FILENAMES = new Set([
  'admin-overrides.json',
  'override-disabled-rules.json',
  'override-allow-once.json',
  'override-sessions.json',
  'override-recent-blocks.json',
  'override-removed-learned-rules.json',
  'machine-id',
]);

const GLOBAL_PROTECTED_CACHE_FILES = new Set([
  'cache/project-identity.json',
  'cache/platform-uuid',
  'cache/machine-id',
]);

const PATH_KEYS = ['file_path', 'path', 'filePath', 'target_file', 'notebook_path', 'notebookPath'];
const NOTEBOOK_PATH_KEYS = ['notebook_path', 'notebookPath', 'file_path', 'path', 'filePath', 'target_file'];
const EDIT_VALUE_KEYS = ['new_string', 'new_str', 'replacement', 'new_source', 'content', 'file_text', 'text', 'patch', 'diff'];
const OLD_VALUE_KEYS = ['old_string', 'old_str'];

const SPACE_VALUE_NON_TARGET_FLAGS = new Set([
  '-k', '-m', '-w', '--workspace', '--filter', '-t', '-run', '-p', '--package',
  '--grep', '-g', '--testNamePattern', '--testPathPattern', '--reporter',
  '--project', '--tag', '-s', '--junitxml', '--junit-xml', '--basetemp',
  '-coverprofile', '--outputFile', '--output', '-o', '--out-dir',
  '--coverage.reportsDirectory', '--coverageDirectory', '--target-dir', '--html',
  '--test-reporter', '--test-reporter-destination', '--test-name-pattern',
  '--config', '-c', '--require', '-r', '--import', '--loader', '--env-file',
  '--conditions',
]);

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function normCase(p) {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

function isDisabledFlag(val) {
  return /^(?:0|false|off)$/i.test(String(val || '').trim());
}

function isEnabledFlag(val) {
  return /^(?:1|true|on)$/i.test(String(val || '').trim());
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function existingRealPath(candidate, seen = new Set()) {
  const resolved = path.resolve(String(candidate || '.'));
  try {
    let cur = resolved;
    const tail = [];
    while (true) {
      let lstat = null;
      try {
        lstat = fs.lstatSync(cur);
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
          const parent = path.dirname(cur);
          if (parent === cur) return resolved;
          tail.push(path.basename(cur));
          cur = parent;
          continue;
        }
        return resolved;
      }

      if (lstat.isSymbolicLink()) {
        let targetExists = false;
        try {
          fs.statSync(cur);
          targetExists = true;
        } catch {
          targetExists = false;
        }
        if (!targetExists) {
          if (seen.has(cur) || seen.size >= 16) {
            return tail.length > 0 ? path.join(cur, ...tail.slice().reverse()) : cur;
          }
          const linkTarget = fs.readlinkSync(cur);
          const nextSeen = new Set(seen);
          nextSeen.add(cur);
          const nextResolved = existingRealPath(path.resolve(path.dirname(cur), linkTarget), nextSeen);
          return tail.length > 0 ? path.join(nextResolved, ...tail.slice().reverse()) : nextResolved;
        }
      }

      let realCur = cur;
      try {
        realCur = fs.realpathSync(cur);
      } catch {
        realCur = cur;
      }
      return tail.length > 0 ? path.join(realCur, ...tail.slice().reverse()) : realCur;
    }
  } catch {
    return resolved;
  }
}

function deepestExistingDir(dir) {
  let cur = existingRealPath(dir);
  while (true) {
    try {
      if (fs.statSync(cur).isDirectory()) {
        return existingRealPath(cur);
      }
    } catch {
      // keep walking up on ENOENT or ENOTDIR
    }
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

function resolveCwd(payload = {}, options = {}, env = process.env) {
  const wsRoot = Array.isArray(payload.workspace_roots) && payload.workspace_roots[0];
  const explicitCwdProvided = Boolean(options.projectDir || options.cwd || payload.cwd || wsRoot);
  const rawCwd = options.projectDir || options.cwd || payload.cwd || wsRoot || env.CLAUDE_PROJECT_DIR || process.cwd();
  return {
    cwd: deepestExistingDir(rawCwd),
    explicitCwdProvided,
  };
}

function resolveRepoRootForDir(dir) {
  try {
    const existingDir = deepestExistingDir(dir);
    if (outsideAnyRepo(existingDir)) return null;
    let toplevel = resolveGitToplevelFast(existingDir);
    if (!toplevel) {
      toplevel = execFileSync('git', ['-C', existingDir, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    }
    if (!toplevel) return null;
    return existingRealPath(toplevel);
  } catch {
    return null;
  }
}

function resolveFeedbackDir(env = process.env) {
  const homeDir = env.HOME || env.USERPROFILE || os.homedir();
  return existingRealPath(env.THUMBGATE_FEEDBACK_DIR || path.join(homeDir, '.thumbgate'));
}

function resolveLedgerDir(env = process.env) {
  const homeDir = env.HOME || env.USERPROFILE || os.homedir();
  return existingRealPath(
    env.THUMBGATE_TDD_LEDGER_DIR
      || env.THUMBGATE_PR_LEDGER_DIR
      || path.join(homeDir, '.thumbgate', 'pr-discipline'),
  );
}

function loadConfig(targetRepoRoot, options = {}) {
  const env = options.env || process.env;
  const roots = targetRepoRoot
    ? [targetRepoRoot]
    : [...new Set([options.projectDir, options.cwd].filter(Boolean))];

  let localEnabled = null;
  const localConfigs = [];
  const prConfigs = [];

  for (const root of roots) {
    const tier2Path = path.join(root, '.thumbgate', 'tdd-gate.json');
    const localCfg = readJsonSafe(tier2Path);
    if (localCfg && typeof localCfg === 'object') {
      localConfigs.push(localCfg);
      if (localEnabled === null && typeof localCfg.enabled === 'boolean') {
        localEnabled = localCfg.enabled;
      }
    }

    const prCfgPath = path.join(root, 'config', 'pr-discipline.json');
    if (fs.existsSync(prCfgPath)) {
      const prCfg = loadDisciplineConfig({ projectDir: root, env });
      if (prCfg && typeof prCfg === 'object') {
        prConfigs.push(prCfg);
      }
    }
  }

  let enabled = false;
  if (isDisabledFlag(env.THUMBGATE_TDD_GATE)) {
    enabled = false;
  } else if (isEnabledFlag(env.THUMBGATE_TDD_GATE)) {
    enabled = true;
  } else if (localEnabled !== null) {
    enabled = localEnabled;
  } else {
    for (const prCfg of prConfigs) {
      const parentOn = prCfg.enabled === true || env.THUMBGATE_PR_DISCIPLINE === '1';
      if (parentOn && prCfg.tddGate && prCfg.tddGate.enabled === true) {
        enabled = true;
        break;
      }
    }
  }

  let mergedWindow = DEFAULTS.windowMinutes;
  let mergedMode = DEFAULTS.mode;

  for (let i = prConfigs.length - 1; i >= 0; i--) {
    const tg = prConfigs[i].tddGate;
    if (tg && typeof tg === 'object') {
      if (tg.windowMinutes !== undefined) mergedWindow = tg.windowMinutes;
      if (tg.mode !== undefined) mergedMode = tg.mode;
    }
  }
  for (let i = localConfigs.length - 1; i >= 0; i--) {
    const lc = localConfigs[i];
    if (lc.windowMinutes !== undefined) mergedWindow = lc.windowMinutes;
    if (lc.mode !== undefined) mergedMode = lc.mode;
  }
  if (env.THUMBGATE_TDD_MODE !== undefined && env.THUMBGATE_TDD_MODE !== '') {
    mergedMode = env.THUMBGATE_TDD_MODE;
  }

  const wmNum = Number(mergedWindow);
  const windowMinutes = Number.isFinite(wmNum) && wmNum > 0 ? wmNum : DEFAULTS.windowMinutes;
  const mode = mergedMode === 'warn' || mergedMode === 'block' ? mergedMode : DEFAULTS.mode;

  return { enabled, windowMinutes, mode };
}

function sessionLedgerId(payload = {}, targetRepoRoot, options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const projectKey = resolveLocalProject(targetRepoRoot || cwd).projectKey;
  const explicitSession = payload.session_id
    || payload.sessionId
    || payload.conversation_id
    || payload.conversationId
    || (payload.session && payload.session.id)
    || env.CLAUDE_SESSION_ID
    || env.CLAUDE_CODE_SESSION_ID
    || env.CODEX_SESSION_ID
    || env.CURSOR_SESSION_ID
    || env.CURSOR_TRACE_ID
    || env.THUMBGATE_SESSION_ID
    || '';
  const sessionKey = explicitSession
    ? String(explicitSession)
    : `anon-${sha256(projectKey).slice(0, 10)}`;
  const hash = sha256(`${projectKey}::${sessionKey}`).slice(0, 16);
  return {
    projectKey,
    sessionKey,
    hash,
  };
}

function ledgerFilePath(payload = {}, targetRepoRoot, options = {}) {
  const env = options.env || process.env;
  const dir = resolveLedgerDir(env);
  const { projectKey, sessionKey, hash } = sessionLedgerId(payload, targetRepoRoot, options);
  return {
    dir,
    file: path.join(dir, `tdd-${hash}.json`),
    projectKey,
    sessionKey,
  };
}

function firstNonEmptyString(objs, keys) {
  for (const obj of objs) {
    if (!obj || typeof obj !== 'object') continue;
    for (const k of keys) {
      if (typeof obj[k] === 'string' && obj[k].length > 0) {
        return obj[k];
      }
    }
  }
  return undefined;
}

function firstDefinedString(objs, keys) {
  for (const obj of objs) {
    if (!obj || typeof obj !== 'object') continue;
    for (const k of keys) {
      if (typeof obj[k] === 'string') {
        return obj[k];
      }
    }
  }
  return undefined;
}

function isChangedEditPayload(obj, rawObj) {
  const editMode = (obj && obj.edit_mode) || (rawObj && rawObj.edit_mode);
  if (editMode === 'delete') return false;
  const objs = [obj, rawObj];
  const newVal = firstNonEmptyString(objs, EDIT_VALUE_KEYS);
  if (!newVal || newVal.trim().length === 0) return false;
  const oldVal = firstDefinedString(objs, OLD_VALUE_KEYS);
  if (oldVal !== undefined && oldVal === newVal) return false;
  return true;
}

function normalizeToolPayload(payload = {}) {
  const rawName = String(payload.tool_name || payload.toolName || '');
  const rawLower = rawName.trim().toLowerCase();
  let preMapped = rawName;
  if (rawLower === 'multi_edit' || rawLower === 'multiedit') preMapped = 'MultiEdit';
  else if (rawLower === 'notebook_edit' || rawLower === 'notebookedit') preMapped = 'NotebookEdit';
  const rawToolInput = payload.tool_input || payload.toolInput || {};
  const { toolName, toolInput } = canonicalizeToolCall(preMapped, rawToolInput);
  return {
    toolName,
    toolInput: toolInput || {},
    rawToolInput,
    hookEventName: String(payload.hook_event_name || payload.hookEventName || ''),
    toolResponse: payload.tool_response !== undefined ? payload.tool_response : (payload.toolResponse ?? null),
  };
}

function extractTargetEntries(toolName, toolInput = {}, rawToolInput = {}) {
  if (toolName === 'MultiEdit') {
    const edits = Array.isArray(toolInput.edits)
      ? toolInput.edits
      : (Array.isArray(rawToolInput.edits) ? rawToolInput.edits : []);
    const rawEdits = Array.isArray(rawToolInput.edits) ? rawToolInput.edits : [];
    if (edits.length > 0) {
      const out = [];
      for (let i = 0; i < edits.length; i++) {
        const item = edits[i] || {};
        const rawItem = rawEdits[i] || {};
        const filePath = firstNonEmptyString([item, rawItem], PATH_KEYS)
          || firstNonEmptyString([toolInput, rawToolInput], PATH_KEYS);
        if (filePath) {
          out.push({
            filePath,
            nonNoop: isChangedEditPayload(item, rawItem),
          });
        }
      }
      return out;
    }
    const topPath = firstNonEmptyString([toolInput, rawToolInput], PATH_KEYS);
    return topPath ? [{ filePath: topPath, nonNoop: false }] : [];
  }

  if (toolName === 'NotebookEdit') {
    const filePath = firstNonEmptyString([toolInput, rawToolInput], NOTEBOOK_PATH_KEYS);
    return filePath
      ? [{ filePath, nonNoop: isChangedEditPayload(toolInput, rawToolInput) }]
      : [];
  }

  if (toolName === 'Edit' || toolName === 'Write') {
    const filePath = firstNonEmptyString([toolInput, rawToolInput], PATH_KEYS);
    return filePath
      ? [{ filePath, nonNoop: isChangedEditPayload(toolInput, rawToolInput) }]
      : [];
  }

  return [];
}

function isInsideOrEqual(normTarget, normDir) {
  if (!normDir) return false;
  if (normTarget === normDir) return true;
  const prefix = normDir.endsWith(path.sep) ? normDir : normDir + path.sep;
  return normTarget.startsWith(prefix);
}

function matchesStateDirProtected(realTarget, stateDir) {
  const normDir = normCase(existingRealPath(stateDir));
  const normTarget = normCase(realTarget);
  if (!isInsideOrEqual(normTarget, normDir)) return false;
  const rel = normTarget.slice(normDir.length).replace(/^[\\/]+/, '').split(path.sep).join('/');
  if (!rel) return false;
  if (GLOBAL_PROTECTED_FILENAMES.has(rel)) return true;
  if (GLOBAL_PROTECTED_CACHE_FILES.has(rel)) return true;
  if (rel === 'admin-overrides.json.lock' || rel.startsWith('admin-overrides.json.lock/')) return true;
  return false;
}

function isGlobalRuntimeProtectedPath(realTarget, env = process.env) {
  const normTarget = normCase(existingRealPath(realTarget));
  const normLedgerDir = normCase(resolveLedgerDir(env));
  if (isInsideOrEqual(normTarget, normLedgerDir)) {
    const rel = normTarget.slice(normLedgerDir.length).replace(/^[\\/]+/, '').split(path.sep).join('/');
    if (/^tdd-[^/]+\.json$/i.test(rel) || /^tdd-[^/]+\.json\.lock(?:\/|$)/i.test(rel)) {
      return true;
    }
  }

  const feedbackDir = resolveFeedbackDir(env);
  if (matchesStateDirProtected(realTarget, feedbackDir)) return true;

  const dashboardDir = adminOverride.dashboard.stateDir(env);
  if (matchesStateDirProtected(realTarget, dashboardDir)) return true;

  return false;
}

function isRepoConfigProtectedPath(realTarget, targetRepoRoot) {
  if (!targetRepoRoot) return false;
  const normTarget = normCase(existingRealPath(realTarget));
  const protectedConfigs = [
    normCase(existingRealPath(path.join(targetRepoRoot, '.thumbgate', 'tdd-gate.json'))),
    normCase(existingRealPath(path.join(targetRepoRoot, 'config', 'pr-discipline.json'))),
  ];
  return protectedConfigs.includes(normTarget);
}

function toPosixRelPath(filePath, targetRepoRoot) {
  if (!targetRepoRoot || !filePath) return null;
  const realRoot = existingRealPath(targetRepoRoot);
  const absTarget = path.isAbsolute(filePath) ? filePath : path.resolve(realRoot, filePath);
  const realTarget = existingRealPath(absTarget);
  const rel = path.relative(realRoot, realTarget).split(path.sep).join('/');
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel;
}

function isExplicitTestFilename(relPath) {
  return /\.(?:test|spec|e2e|integration)\.[a-z0-9]+$/i.test(relPath)
    || /_(?:test|spec)\.[a-z0-9]+$/i.test(relPath)
    || /(?:^|\/)test_[^/]+\.py$/i.test(relPath)
    || /(?:Test|Tests|Spec)\.(?:java|kt|scala|cs|swift|php)$/.test(relPath);
}

function isTestFile(filePath, targetRepoRoot) {
  const rel = toPosixRelPath(filePath, targetRepoRoot);
  if (!rel) return false;
  if (/(?:^|\/)(?:fixtures?|__fixtures__|__mocks__)(?:\/|$)/i.test(rel)) return false;
  if (!CODE_TEST_EXT_RE.test(rel)) return false;
  if (isExplicitTestFilename(rel)) return true;
  if (/(?:^|\/)(?:conftest\.py|__init__\.py|setup[^/]*(?:\/|$))/i.test(rel)) return false;
  if (/(?:^|\/)(?:helpers?|test-utils?|common|mocks?|support)(?:\/|$)/i.test(rel)) return false;
  return /^(?:tests?|__tests__|specs?|e2e)(?:\/|$)/i.test(rel)
    || /(?:^|\/)(?:tests?|__tests__|e2e)(?:\/|$)/i.test(rel);
}

function isSourceFile(filePath, targetRepoRoot) {
  const rel = toPosixRelPath(filePath, targetRepoRoot);
  if (!rel) return false;
  if (isTestFile(filePath, targetRepoRoot)) return false;
  if (/\.d\.ts$/i.test(rel)) return false;
  if (/\.(?:stories|bench)\.[a-z0-9]+$/i.test(rel)) return false;
  if (/(?:^|\/)\.(?:eslintrc|prettierrc|babelrc|stylelintrc|lintstagedrc|commitlintrc)(?:\.[a-z0-9]+)?$/i.test(rel)) {
    return false;
  }
  if (/^(?:tests?|__tests__|specs?|e2e|docs|\.changeset|\.github|\.claude|\.cursor|\.agents|config|node_modules|dist|build|coverage|vendor|proof|evals|migrations|support|mocks|fixtures?|__fixtures__|__mocks__|test-utils?)(?:\/|$)/i.test(rel)) {
    return false;
  }
  if (/^packages\/[^/]+\/(?:dist|build|coverage)(?:\/|$)/i.test(rel)) return false;
  if (/(?:^|\/)(?:tests?|__tests__|e2e)\/(?:.*\/)?(?:helpers?|test-utils?|common|support|mocks?|setup[^/]*)(?:\/|$)/i.test(rel)) {
    return false;
  }
  if (/(?:^|\/)(?:tests?|__tests__|e2e)\/(?:.*\/)?(?:conftest|__init__)\.py$/i.test(rel)) return false;
  if (/(?:^|\/)(?:__tests__|__mocks__|fixtures?|__fixtures__|test-utils?|node_modules|vendor)(?:\/|$)/i.test(rel)) {
    return false;
  }
  if (/^(?:(?:packages|apps)\/[^/]+\/)?[^/]+\.config\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(rel)) {
    return false;
  }
  if (/^(?:(?:packages|apps)\/[^/]+\/)?(?:jest|vitest)\.setup\.[a-z0-9]+$/i.test(rel)) {
    return false;
  }
  if (/(?:^|\/)(?:conftest|__init__)\.py$/i.test(rel)) return false;
  return SOURCE_EXT_RE.test(rel);
}

// --- POSIX Lexer & Shell Parser ---

function consumeSingleQuoted(str, start) {
  let i = start + 1;
  while (i < str.length) {
    if (str[i] === '\'') return i + 1;
    i++;
  }
  return i;
}

function consumeParamExpansion(str, start) {
  // start points at '$' of '${'
  let i = start + 2;
  let depth = 1;
  while (i < str.length && depth > 0) {
    const ch = str[i];
    if (ch === '\\') {
      i += Math.min(2, str.length - i);
    } else if (ch === '\'') {
      i = consumeSingleQuoted(str, i);
    } else if (ch === '"') {
      i = consumeDoubleQuoted(str, i);
    } else if (ch === '$' && str[i + 1] === '(') {
      i = consumeDollarParen(str, i);
    } else if (ch === '$' && str[i + 1] === '{') {
      depth++;
      i += 2;
    } else if (ch === '}') {
      depth--;
      i++;
    } else {
      i++;
    }
  }
  return i;
}

function consumeBackticks(str, start) {
  let i = start + 1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\') {
      i += Math.min(2, str.length - i);
    } else if (ch === '`') {
      return i + 1;
    } else {
      i++;
    }
  }
  return i;
}

function consumeDollarParen(str, start) {
  // start points at '$' of '$(', or handle arithmetic '$((...))' cleanly
  let i = start + 2;
  let parenDepth = 1;
  while (i < str.length && parenDepth > 0) {
    const ch = str[i];
    if (ch === '\\') {
      i += Math.min(2, str.length - i);
    } else if (ch === '\'') {
      i = consumeSingleQuoted(str, i);
    } else if (ch === '"') {
      i = consumeDoubleQuoted(str, i);
    } else if (ch === '`') {
      i = consumeBackticks(str, i);
    } else if (ch === '$' && str[i + 1] === '{') {
      i = consumeParamExpansion(str, i);
    } else if (ch === '(') {
      parenDepth++;
      i++;
    } else if (ch === ')') {
      parenDepth--;
      i++;
    } else {
      i++;
    }
  }
  return i;
}

function consumeDoubleQuoted(str, start) {
  let i = start + 1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\') {
      // Skip escaped chars inside double quotes including \", \\, \$, \`
      i += Math.min(2, str.length - i);
    } else if (ch === '"') {
      return i + 1;
    } else if (ch === '$' && str[i + 1] === '(') {
      i = consumeDollarParen(str, i);
    } else if (ch === '$' && str[i + 1] === '{') {
      i = consumeParamExpansion(str, i);
    } else if (ch === '`') {
      i = consumeBackticks(str, i);
    } else {
      i++;
    }
  }
  return i;
}

function consumeBalancedGroup(str, start, openCh, closeCh) {
  let i = start + 1;
  let depth = 1;
  while (i < str.length && depth > 0) {
    const ch = str[i];
    if (ch === '\\') {
      i += Math.min(2, str.length - i);
    } else if (ch === '\'') {
      i = consumeSingleQuoted(str, i);
    } else if (ch === '"') {
      i = consumeDoubleQuoted(str, i);
    } else if (ch === '`') {
      i = consumeBackticks(str, i);
    } else if (ch === '$' && str[i + 1] === '(') {
      i = consumeDollarParen(str, i);
    } else if (ch === '$' && str[i + 1] === '{') {
      i = consumeParamExpansion(str, i);
    } else if (ch === openCh) {
      depth++;
      i++;
    } else if (ch === closeCh) {
      depth--;
      i++;
    } else {
      i++;
    }
  }
  return i;
}

function consumeHeredocs(str, start, heredocs) {
  let i = start;
  while (heredocs.length > 0 && i < str.length) {
    const spec = heredocs.shift();
    while (i < str.length) {
      const nl = str.indexOf('\n', i);
      const line = nl === -1 ? str.slice(i) : str.slice(i, nl);
      i = nl === -1 ? str.length : nl + 1;
      const candidate = spec.stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate === spec.delim) break;
    }
  }
  return i;
}

function lexTopLevelShell(command) {
  const str = String(command || '');
  const statements = [];
  const heredocs = [];

  let curClauses = []; // array of { opFromPrev: '&&'|'||'|null, segments: string[] }
  let curSegments = [];
  let buf = '';
  let nextClauseOp = null;
  let atTokenStart = true;
  let atCommandPos = true;

  function flushSegment() {
    const trimmed = buf.trim();
    buf = '';
    if (trimmed) {
      curSegments.push(trimmed);
    }
    return trimmed;
  }

  function flushClause(upcomingOp) {
    flushSegment();
    if (curSegments.length > 0) {
      curClauses.push({ op: nextClauseOp, segments: curSegments });
      curSegments = [];
    }
    nextClauseOp = upcomingOp;
  }

  function flushStatement(background) {
    flushClause(null);
    if (curClauses.length > 0) {
      statements.push({ clauses: curClauses, background });
      curClauses = [];
    }
    nextClauseOp = null;
    atTokenStart = true;
    atCommandPos = true;
  }

  let i = 0;
  while (i < str.length) {
    const ch = str[i];

    // Line comment when '#' begins a token
    if (ch === '#' && atTokenStart) {
      const nl = str.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
      continue;
    }

    // Backslash escape outside quotes
    if (ch === '\\') {
      if (str[i + 1] === '\n') {
        i += 2;
        continue;
      }
      const next = Math.min(i + 2, str.length);
      buf += str.slice(i, next);
      i = next;
      atTokenStart = false;
      continue;
    }

    // Whitespace (excluding '\n')
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      if (buf.length > 0 && !/\s$/.test(buf)) buf += ' ';
      i++;
      atTokenStart = true;
      continue;
    }

    // Statement separators: ';' '\n' '&' (checking redirections first!)
    if (ch === '\n') {
      flushStatement(false);
      i++;
      if (heredocs.length > 0) {
        i = consumeHeredocs(str, i, heredocs);
      }
      continue;
    }
    if (ch === ';') {
      flushStatement(false);
      i++;
      continue;
    }

    // Check control-flow keywords at command position
    if (atCommandPos && atTokenStart && /[A-Za-z]/.test(ch)) {
      const mKw = str.slice(i).match(/^([A-Za-z]+)(?=[\s;|&()<>]|$)/);
      if (mKw && CONTROL_FLOW_KEYWORDS.has(mKw[1])) {
        return { hasControlFlow: true, statements: [] };
      }
    }

    // Quoted & substitution spans
    if (ch === '\'') {
      const end = consumeSingleQuoted(str, i);
      buf += str.slice(i, end);
      i = end;
      atTokenStart = false;
      atCommandPos = false;
      continue;
    }
    if (ch === '"') {
      const end = consumeDoubleQuoted(str, i);
      buf += str.slice(i, end);
      i = end;
      atTokenStart = false;
      atCommandPos = false;
      continue;
    }
    if (ch === '`') {
      const end = consumeBackticks(str, i);
      buf += str.slice(i, end);
      i = end;
      atTokenStart = false;
      atCommandPos = false;
      continue;
    }
    if (ch === '$' && str[i + 1] === '(') {
      const end = consumeDollarParen(str, i);
      buf += str.slice(i, end);
      i = end;
      atTokenStart = false;
      atCommandPos = false;
      continue;
    }
    if (ch === '$' && str[i + 1] === '{') {
      const end = consumeParamExpansion(str, i);
      buf += str.slice(i, end);
      i = end;
      atTokenStart = false;
      atCommandPos = false;
      continue;
    }

    // Subshell (...) or brace group { ...; } at command position
    if (ch === '(' && atCommandPos) {
      const end = consumeBalancedGroup(str, i, '(', ')');
      buf += str.slice(i, end);
      i = end;
      atTokenStart = false;
      atCommandPos = false;
      continue;
    }
    if (ch === '{' && atCommandPos && /\s/.test(str[i + 1] || '')) {
      const end = consumeBalancedGroup(str, i, '{', '}');
      buf += str.slice(i, end);
      i = end;
      atTokenStart = false;
      atCommandPos = false;
      continue;
    }

    // Redirections with '&' before treating '&' as background / '&&'
    const redirFdMatch = atTokenStart
      ? str.slice(i).match(/^(?:[0-9]*>&[0-9-]+|[0-9]*<&[0-9-]+|&>>?)/)
      : str.slice(i).match(/^(?:>&[0-9-]+|<&[0-9-]+|&>>?)/);
    if (redirFdMatch) {
      buf += redirFdMatch[0];
      i += redirFdMatch[0].length;
      atTokenStart = false;
      continue;
    }

    // Here-string <<< vs heredoc << / <<-
    if (str.startsWith('<<<', i)) {
      buf += '<<<';
      i += 3;
      atTokenStart = false;
      continue;
    }
    if (str.startsWith('<<', i)) {
      const hdMatch = str.slice(i).match(/^<<(-?)\s*(?:\\([^\s;|&<>'"]+)|(['"]?)([^\s;|&<>'"]+)\3)/);
      if (hdMatch) {
        heredocs.push({
          stripTabs: Boolean(hdMatch[1]),
          delim: hdMatch[2] || hdMatch[4],
        });
        buf += hdMatch[0];
        i += hdMatch[0].length;
        atTokenStart = false;
        continue;
      }
      buf += '<<';
      i += 2;
      atTokenStart = false;
      continue;
    }

    // Logical &&, ||, pipe |&, |, background &
    if (str.startsWith('&&', i)) {
      flushClause('&&');
      i += 2;
      atTokenStart = true;
      atCommandPos = true;
      continue;
    }
    if (str.startsWith('||', i)) {
      flushClause('||');
      i += 2;
      atTokenStart = true;
      atCommandPos = true;
      continue;
    }
    if (str.startsWith('|&', i)) {
      flushSegment();
      i += 2;
      atTokenStart = true;
      atCommandPos = true;
      continue;
    }
    if (ch === '|') {
      flushSegment();
      i += 1;
      atTokenStart = true;
      atCommandPos = true;
      continue;
    }
    if (ch === '&') {
      flushStatement(true);
      i += 1;
      continue;
    }

    buf += ch;
    i++;
    atTokenStart = false;
    // Stay in atCommandPos while scanning leading VAR=val assignments if '=' encountered?
    // Wait: if the previous char ended an assignment token, next space restores atTokenStart=true
    // Keep atCommandPos = false for regular words (handled after word completes via assignment check)
    atCommandPos = false;
  }

  flushStatement(false);
  return { hasControlFlow: false, statements };
}

function unwrapOuterGroup(segment) {
  const s = String(segment || '').trim();
  if (!s) return null;
  if (s[0] === '(') {
    const end = consumeBalancedGroup(s, 0, '(', ')');
    if (end === s.length) {
      return { kind: 'subshell', inner: s.slice(1, -1) };
    }
  } else if (s[0] === '{' && /\s/.test(s[1] || '')) {
    const end = consumeBalancedGroup(s, 0, '{', '}');
    if (end === s.length) {
      return { kind: 'brace', inner: s.slice(1, -1) };
    }
  }
  return null;
}

function tokenizeShellArgs(segment) {
  const str = String(segment || '');
  const tokens = [];
  let i = 0;
  while (i < str.length) {
    while (i < str.length && /\s/.test(str[i])) i++;
    if (i >= str.length) break;
    const start = i;
    let unquoted = '';
    let quoted = false;

    while (i < str.length && !/\s/.test(str[i])) {
      const ch = str[i];
      if (ch === '\'') {
        quoted = true;
        i++;
        while (i < str.length && str[i] !== '\'') {
          unquoted += str[i];
          i++;
        }
        if (i < str.length && str[i] === '\'') i++;
      } else if (ch === '"') {
        quoted = true;
        i++;
        while (i < str.length && str[i] !== '"') {
          if (str[i] === '\\' && i + 1 < str.length && /["\\$`\n]/.test(str[i + 1])) {
            if (str[i + 1] !== '\n') unquoted += str[i + 1];
            i += 2;
          } else {
            unquoted += str[i];
            i++;
          }
        }
        if (i < str.length && str[i] === '"') i++;
      } else if (ch === '\\') {
        if (i + 1 < str.length) {
          if (str[i + 1] !== '\n') unquoted += str[i + 1];
          i += 2;
        } else {
          i++;
        }
      } else if (ch === '$' && str[i + 1] === '(') {
        const end = consumeDollarParen(str, i);
        unquoted += str.slice(i, end);
        i = end;
      } else if (ch === '$' && str[i + 1] === '{') {
        const end = consumeParamExpansion(str, i);
        unquoted += str.slice(i, end);
        i = end;
      } else if (ch === '`') {
        const end = consumeBackticks(str, i);
        unquoted += str.slice(i, end);
        i = end;
      } else {
        unquoted += ch;
        i++;
      }
    }
    tokens.push({
      raw: str.slice(start, i),
      unquoted,
      quoted,
    });
  }
  return tokens;
}

function stripRedirectionsFromSegment(segment) {
  let out = '';
  let i = 0;
  const s = String(segment || '');
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\'') {
      const end = consumeSingleQuoted(s, i);
      out += s.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '"') {
      const end = consumeDoubleQuoted(s, i);
      out += s.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '\\') {
      const next = Math.min(i + 2, s.length);
      out += s.slice(i, next);
      i = next;
      continue;
    }
    const redirFd = s.slice(i).match(/^(?:[0-9]*>&[0-9-]+|[0-9]*<&[0-9-]+|<<<\s*(?:"[^"]*"|'[^']*'|\S+)|<<-?\s*(?:\\[^\s;|&<>'"]+|"[^"]*"|'[^']*'|\S+)|(?:[0-9]*&?>>?|[0-9]*<)\s*(?:"[^"]*"|'[^']*'|\S+))/);
    const prevIsSpaceOrStart = i === 0 || /\s/.test(s[i - 1]);
    if (redirFd && (prevIsSpaceOrStart || !/^[0-9]/.test(redirFd[0]))) {
      out += ' ';
      i += redirFd[0].length;
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
}

function isExistingDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveCdTarget(tokens, curCwd, env = process.env) {
  if (!tokens.length || tokens[0].unquoted !== 'cd') return { matched: false };
  let idx = 1;
  while (idx < tokens.length) {
    const t = tokens[idx].unquoted;
    if (t === '--') {
      idx++;
      break;
    }
    if (t === '-P' || t === '-L') {
      idx++;
      continue;
    }
    if (t.startsWith('-') && t.length > 1) return { matched: true, valid: false };
    break;
  }
  if (idx >= tokens.length) {
    const home = env.HOME || env.USERPROFILE || os.homedir();
    const target = existingRealPath(home);
    return { matched: true, valid: isExistingDir(target), target };
  }
  if (idx !== tokens.length - 1) return { matched: true, valid: false };
  const rawArg = tokens[idx].unquoted;
  if (rawArg === '-' || /\$\(|\`/.test(tokens[idx].raw)) return { matched: true, valid: false };
  const resolved = path.resolve(curCwd, rawArg);
  return {
    matched: true,
    valid: isExistingDir(resolved),
    target: existingRealPath(resolved),
  };
}

function isBenignSetup(segment, curCwd, env = process.env) {
  const clean = stripRedirectionsFromSegment(segment);
  const tokens = tokenizeShellArgs(clean);
  if (tokens.length === 0) return { benign: false };

  const cmd = tokens[0].unquoted;
  if ((cmd === ':' || cmd === 'true') && tokens.length === 1) {
    return { benign: true, nextCwd: curCwd };
  }

  if (cmd === 'export') {
    if (tokens.length < 2) return { benign: false };
    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i].unquoted.startsWith('-')) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i].raw) || /\$\(|`/.test(tokens[i].raw)) {
        return { benign: false };
      }
    }
    return { benign: true, nextCwd: curCwd };
  }

  const allVarAssign = tokens.every((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.raw) && !/\$\(|`/.test(t.raw));
  if (allVarAssign) {
    return { benign: true, nextCwd: curCwd };
  }

  const cd = resolveCdTarget(tokens, curCwd, env);
  if (cd.matched) {
    return cd.valid ? { benign: true, nextCwd: cd.target } : { benign: false };
  }

  return { benign: false };
}

function stripExecutionPrefixes(tokens, curCwd) {
  let idx = 0;
  let effectiveCwd = curCwd;
  let cwdInvalid = false;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.raw)) {
      idx++;
      continue;
    }

    const base = path.basename(tok.unquoted);
    if (base === 'env') {
      idx++;
      while (idx < tokens.length) {
        const opt = tokens[idx].unquoted;
        if (opt === '-i' || opt === '--ignore-environment') {
          idx++;
        } else if (opt === '-u' || opt === '--unset') {
          idx += 2;
        } else if (opt.startsWith('--unset=')) {
          idx++;
        } else if (opt === '-C' || opt === '--chdir') {
          const dirArg = tokens[idx + 1]?.unquoted;
          if (!dirArg) {
            cwdInvalid = true;
            break;
          }
          const resolved = path.resolve(effectiveCwd, dirArg);
          if (!isExistingDir(resolved)) cwdInvalid = true;
          effectiveCwd = existingRealPath(resolved);
          idx += 2;
        } else if (opt.startsWith('-C') && opt.length > 2) {
          const dirArg = opt.slice(2);
          const resolved = path.resolve(effectiveCwd, dirArg);
          if (!isExistingDir(resolved)) cwdInvalid = true;
          effectiveCwd = existingRealPath(resolved);
          idx++;
        } else if (opt.startsWith('--chdir=')) {
          const dirArg = opt.slice('--chdir='.length);
          const resolved = path.resolve(effectiveCwd, dirArg);
          if (!isExistingDir(resolved)) cwdInvalid = true;
          effectiveCwd = existingRealPath(resolved);
          idx++;
        } else if (opt === '--') {
          idx++;
          break;
        } else if (opt.startsWith('-')) {
          idx++;
        } else {
          break;
        }
      }
      continue;
    }

    if (base === 'timeout') {
      idx++;
      while (idx < tokens.length) {
        const opt = tokens[idx].unquoted;
        if (opt === '-s' || opt === '--signal' || opt === '-k' || opt === '--kill-after') {
          idx += 2;
        } else if (opt.startsWith('--signal=') || opt.startsWith('--kill-after=') || opt === '--preserve-status' || opt === '--foreground' || opt === '--verbose' || opt === '-v') {
          idx++;
        } else if (opt.startsWith('-')) {
          idx++;
        } else {
          break;
        }
      }
      if (idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[idx].unquoted)) {
        idx++;
      }
      continue;
    }

    break;
  }

  return {
    rest: tokens.slice(idx),
    effectiveCwd,
    cwdInvalid,
  };
}

function tryUnwrapShellCommand(tokens) {
  if (tokens.length < 3) return null;
  const bin = path.basename(tokens[0].unquoted);
  if (bin !== 'sh' && bin !== 'bash' && bin !== 'zsh') return null;

  let i = 1;
  let sawC = false;
  while (i < tokens.length) {
    const opt = tokens[i].unquoted;
    if (opt === '--noexec') return { noexec: true };
    if (opt === '-o' || opt === '+o') {
      if (tokens[i + 1]?.unquoted === 'noexec') return { noexec: true };
      i += 2;
      continue;
    }
    if (opt === '--') {
      i++;
      break;
    }
    if (/^-[A-Za-z]+$/.test(opt)) {
      if (opt.includes('n')) return { noexec: true };
      if (opt.includes('c')) {
        sawC = true;
        i++;
        break;
      }
      i++;
      continue;
    }
    if (opt.startsWith('-')) {
      i++;
      continue;
    }
    break;
  }

  if (!sawC) return null;
  if (tokens[i]?.unquoted === '--') i++;
  if (i >= tokens.length) return null;
  return { noexec: false, innerCommand: tokens[i].unquoted };
}

function hasProbeFlag(tokens) {
  return tokens.some((t) => /^(?:-h|--help|--version|-V|--list|--listTests|--collect-only|--co|--no-run)$/.test(t.unquoted));
}

function matchNormalizedTestRunner(restTokens) {
  if (restTokens.length === 0 || hasProbeFlag(restTokens)) return false;
  const rebuilt = restTokens.map((t) => t.unquoted);
  const bin = path.basename(rebuilt[0]);
  const joined = [bin, ...rebuilt.slice(1)].join(' ');

  if (bin === 'npm') {
    return /^npm(?:\s+(?:--prefix(?:=|\s+)\S+|--workspace(?:=|\s+)\S+|-w\s+\S+|--silent|-s))*\s+(?:test|t|run\s+test(?:$|[:_-](?!lint\b|typecheck\b|format\b)\S*))(?:$|\s)/.test(joined);
  }
  if (bin === 'pnpm') {
    return /^pnpm(?:\s+(?:--filter(?:=|\s+)\S+|--dir(?:=|\s+)\S+))*(?:\s+(?:exec|run))?\s+(?:test(?:$|[:_-](?!lint\b|typecheck\b|format\b)\S*)|vitest|jest|mocha)(?:$|\s)/.test(joined);
  }
  if (bin === 'yarn') {
    return /^yarn(?:\s+(?:--cwd(?:=|\s+)\S+|workspace\s+\S+))*(?:\s+run)?\s+(?:test(?:$|[:_-](?!lint\b|typecheck\b|format\b)\S*)|vitest|jest|mocha)(?:$|\s)/.test(joined);
  }
  if (bin === 'npx') {
    return /^npx(?:\s+-y)?\s+(?:jest|vitest|mocha|ava|playwright\s+test|tsx\s+--test)(?:$|\s)/.test(joined);
  }
  if (bin === 'node') {
    return /^node(?:\s+(?:-(?:r|C)\s+\S+|--(?:require|import|loader|env-file|conditions|test-name-pattern|test-reporter|test-reporter-destination)(?:=\S+|\s+\S+)|--(?!eval\b|print\b|check\b)[\w-]+(?:=\S+)?))*\s+--test(?:$|\s)/.test(joined);
  }
  if (bin === 'bun' || bin === 'deno' || bin === 'go' || bin === 'rspec' || bin === 'rake' || bin === 'mvn' || bin === 'gradle' || bin === 'gradlew' || bin === 'dotnet' || bin === 'mix' || bin === 'swift' || bin === 'make') {
    if (bin === 'rspec') return true;
    return new RegExp(`^${bin}\\s+test(?:$|\\s)`).test(joined);
  }
  if (bin === 'pytest' || bin === 'phpunit' || bin === 'ctest' || bin === 'vitest' || bin === 'jest' || bin === 'mocha' || bin === 'ava') {
    return true;
  }
  if (bin === 'uv') {
    return /^uv\s+run\s+pytest(?:$|\s)/.test(joined);
  }
  if (bin === 'python' || bin === 'python3') {
    return /^python3?\s+-m\s+(?:pytest|unittest)(?:$|\s)/.test(joined);
  }
  if (bin === 'cargo') {
    return /^cargo\s+(?:nextest\s+run|test)(?:$|\s)/.test(joined);
  }
  if (bin === 'bundle') {
    return /^bundle\s+exec\s+rspec(?:$|\s)/.test(joined);
  }
  return false;
}

function parseTestCommand(command, options = {}) {
  const {
    isFailure = false,
    exitCode = null,
    cwd = process.cwd(),
    env = process.env,
    failureMasked = false,
    depth = 0,
  } = options;

  if (depth > 8) {
    return { matched: false, matches: [], finalCwd: deepestExistingDir(cwd) };
  }
  if (isFailure && (exitCode === 126 || exitCode === 127)) {
    return { matched: false, matches: [], finalCwd: deepestExistingDir(cwd) };
  }

  const lexed = lexTopLevelShell(command);
  if (lexed.hasControlFlow || lexed.statements.length === 0) {
    return { matched: false, matches: [], finalCwd: deepestExistingDir(cwd) };
  }

  const matches = [];
  let runningCwd = deepestExistingDir(cwd);
  const multiStmtMasked = lexed.statements.length > 1;

  for (const stmt of lexed.statements) {
    if (stmt.background) continue;
    const hasOrInStmt = stmt.clauses.some((c) => c.op === '||');
    const stmtMasked = failureMasked || hasOrInStmt || multiStmtMasked;

    // Truncate at first || clause
    const firstOrIdx = stmt.clauses.findIndex((c) => c.op === '||');
    const preOrClauses = firstOrIdx === -1 ? stmt.clauses : stmt.clauses.slice(0, firstOrIdx);

    for (let cIdx = 0; cIdx < preOrClauses.length; cIdx++) {
      const clause = preOrClauses[cIdx];
      const segments = clause.segments;

      // In failure or masked context, do NOT continue across && unless prior clause is single benign setup
      let stopClauseChainAfterThis = false;

      for (let sIdx = 0; sIdx < segments.length; sIdx++) {
        const segRaw = segments[sIdx];
        const segMasked = stmtMasked || (segments.length > 1 && sIdx < segments.length - 1);
        const segCwd = runningCwd;

        const wrapper = unwrapOuterGroup(segRaw);
        if (wrapper) {
          const innerRes = parseTestCommand(wrapper.inner, {
            isFailure,
            exitCode,
            cwd: segCwd,
            env,
            failureMasked: segMasked,
            depth: depth + 1,
          });
          if (innerRes.matched) {
            matches.push(...innerRes.matches);
          }
          if (wrapper.kind === 'brace' && innerRes.finalCwd) {
            runningCwd = innerRes.finalCwd;
          }
          if (isFailure || stmtMasked) {
            // Only continue past wrapper if single-segment benign setup (e.g. { cd repo-B; })
            const innerClean = stripRedirectionsFromSegment(wrapper.inner);
            const innerBenign = !/[;&|\n]/.test(innerClean) && isBenignSetup(innerClean, segCwd, env).benign;
            if (!innerBenign) stopClauseChainAfterThis = true;
          }
          continue;
        }

        const cleanSeg = stripRedirectionsFromSegment(segRaw);
        const tokens = tokenizeShellArgs(cleanSeg);
        if (tokens.length === 0) continue;

        const { rest, effectiveCwd, cwdInvalid } = stripExecutionPrefixes(tokens, segCwd);
        if (cwdInvalid) {
          if (isFailure || stmtMasked) stopClauseChainAfterThis = true;
          continue;
        }

        // Check cd updates when segment is a plain cd (single-segment clause)
        const benignCheck = segments.length === 1 ? isBenignSetup(cleanSeg, segCwd, env) : { benign: false };
        if (benignCheck.benign && benignCheck.nextCwd && segments.length === 1) {
          runningCwd = benignCheck.nextCwd;
        } else if (segments.length === 1 && tokens[0]?.unquoted === 'cd') {
          const cd = resolveCdTarget(tokens, segCwd, env);
          if (cd.matched && cd.valid) {
            runningCwd = cd.target;
          } else if (cd.matched && !cd.valid) {
            if (isFailure || stmtMasked) stopClauseChainAfterThis = true;
            continue;
          }
        }

        const shUnwrap = tryUnwrapShellCommand(rest);
        if (shUnwrap) {
          if (!shUnwrap.noexec && shUnwrap.innerCommand) {
            const innerRes = parseTestCommand(shUnwrap.innerCommand, {
              isFailure,
              exitCode,
              cwd: effectiveCwd,
              env,
              failureMasked: segMasked,
              depth: depth + 1,
            });
            if (innerRes.matched) {
              matches.push(...innerRes.matches);
            }
          }
          if (isFailure || stmtMasked) stopClauseChainAfterThis = true;
          continue;
        }

        if (matchNormalizedTestRunner(rest)) {
          matches.push({
            effectiveCwd,
            unwrappedSegment: cleanSeg,
          });
        }

        if ((isFailure || stmtMasked) && !(segments.length === 1 && benignCheck.benign)) {
          stopClauseChainAfterThis = true;
        }
      }

      if (stopClauseChainAfterThis) break;
    }
  }

  return {
    matched: matches.length > 0,
    matches,
    finalCwd: runningCwd,
  };
}

function resolveBashRepoRoot(matchEntry, cwd, explicitCwdProvided, env = process.env) {
  const cleanSeg = stripRedirectionsFromSegment(matchEntry?.unwrappedSegment || '');
  const tokens = tokenizeShellArgs(cleanSeg);
  if (tokens.length === 0) return null;

  const baseCwd = matchEntry?.effectiveCwd ? deepestExistingDir(matchEntry.effectiveCwd) : deepestExistingDir(cwd);
  const { rest, effectiveCwd, cwdInvalid } = stripExecutionPrefixes(tokens, baseCwd);
  if (cwdInvalid || rest.length === 0) return null;

  const explicitTargetStrings = [];
  const positionalCandidates = [];

  let i = 0;
  const launcherBin = path.basename(rest[0].unquoted);
  i++;

  let afterPkgMgr = launcherBin === 'npm' || launcherBin === 'pnpm' || launcherBin === 'yarn' || launcherBin === 'bun';
  if (launcherBin === 'npx') {
    if (rest[i]?.unquoted === '-y') i++;
    if (rest[i]?.unquoted.startsWith('@')) i++; // @scope/pkg
    if (i < rest.length) i++; // runner binary (jest/vitest/mocha/ava/playwright/tsx)
    afterPkgMgr = false;
  } else if (launcherBin === 'uv' && rest[i]?.unquoted === 'run') {
    i++;
    if (i < rest.length) i++; // pytest
    afterPkgMgr = false;
  } else if ((launcherBin === 'python' || launcherBin === 'python3') && rest[i]?.unquoted === '-m') {
    i++;
    if (i < rest.length) i++; // pytest/unittest
    afterPkgMgr = false;
  } else if (launcherBin === 'bundle' && rest[i]?.unquoted === 'exec') {
    i++;
    if (i < rest.length) i++; // rspec
    afterPkgMgr = false;
  }

  // Strip package-manager subcommands/flags & test runner subcommands carefully
  let consumedRun = false;
  while (i < rest.length) {
    const rawTok = rest[i].unquoted;
    const lowTok = rawTok.toLowerCase();

    // Target directory flags (--prefix, --manifest-path, --rootdir/--rootDir, --root, --roots, --dir, --cwd)
    if (rawTok === '--prefix' || rawTok === '--manifest-path' || lowTok === '--rootdir'
      || rawTok === '--root' || rawTok === '--dir' || rawTok === '--cwd') {
      if (rest[i + 1]) explicitTargetStrings.push(rest[i + 1].unquoted);
      i += 2;
      continue;
    }
    if (rawTok === '--roots') {
      if (rest[i + 1]) {
        for (const part of rest[i + 1].unquoted.split(',').filter(Boolean)) {
          explicitTargetStrings.push(part);
        }
      }
      i += 2;
      continue;
    }
    if (/^--(?:prefix|manifest-path|root|dir|cwd)=/i.test(rawTok) || /^--rootdir=/i.test(lowTok)) {
      const val = rawTok.slice(rawTok.indexOf('=') + 1);
      if (val) explicitTargetStrings.push(val);
      i++;
      continue;
    }
    if (rawTok.startsWith('--roots=')) {
      const val = rawTok.slice('--roots='.length);
      for (const part of val.split(',').filter(Boolean)) {
        explicitTargetStrings.push(part);
      }
      i++;
      continue;
    }

    if (SPACE_VALUE_NON_TARGET_FLAGS.has(rawTok)) {
      i += 2;
      continue;
    }
    if (rawTok.startsWith('-')) {
      i++;
      continue;
    }

    // Consume 'run <script>' ONLY immediately after a package manager (NEVER after vitest/jest/npx!)
    if (afterPkgMgr && !consumedRun && (rawTok === 'run' || rawTok === 'exec')) {
      consumedRun = true;
      i++;
      if (i < rest.length && /^(?:test(?:$|[:_-]\S*)|vitest|jest|mocha)$/i.test(rest[i].unquoted)) {
        i++;
      }
      afterPkgMgr = false;
      continue;
    }
    if (afterPkgMgr && !consumedRun && (rawTok === 'workspace' || rawTok === 'test' || rawTok === 't')) {
      if (rawTok === 'workspace') {
        i += 2;
      } else {
        i++;
        afterPkgMgr = false;
      }
      continue;
    }
    if (!afterPkgMgr && (rawTok === 'test' || rawTok === 'nextest')) {
      if (rawTok === 'nextest' && rest[i + 1]?.unquoted === 'run') {
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    // Any remaining non-flag positional token that looks like a path or exists under effectiveCwd
    if (rawTok.includes('/') || rawTok.includes('.') || fs.existsSync(path.resolve(effectiveCwd, rawTok))) {
      positionalCandidates.push(rawTok);
    }
    i++;
  }

  const allTargets = [...explicitTargetStrings, ...positionalCandidates];
  if (allTargets.length > 0) {
    const targetRoots = new Set();
    for (const t of allTargets) {
      const abs = path.resolve(effectiveCwd, t);
      let dirForTarget = abs;
      try {
        if (fs.statSync(abs).isFile()) dirForTarget = path.dirname(abs);
      } catch {
        // non-existent path; use deepest existing dir inside resolveRepoRootForDir
      }
      const root = resolveRepoRootForDir(dirForTarget);
      if (!root) return null;
      targetRoots.add(normCase(root));
      if (targetRoots.size > 1) return null;
    }
    const firstAbs = path.resolve(effectiveCwd, allTargets[0]);
    let firstDir = firstAbs;
    try {
      if (fs.statSync(firstAbs).isFile()) firstDir = path.dirname(firstAbs);
    } catch {
      // keep firstAbs
    }
    return resolveRepoRootForDir(firstDir);
  }

  const rootCwd = deepestExistingDir(cwd);
  if (normCase(effectiveCwd) !== normCase(rootCwd)) {
    return resolveRepoRootForDir(effectiveCwd);
  }

  const cwdRepo = resolveRepoRootForDir(rootCwd);
  if (cwdRepo) return cwdRepo;

  if (env.CLAUDE_PROJECT_DIR) {
    const projectReal = existingRealPath(env.CLAUDE_PROJECT_DIR);
    if (!explicitCwdProvided || isInsideOrEqual(normCase(projectReal), normCase(rootCwd))) {
      return resolveRepoRootForDir(projectReal);
    }
  }
  return null;
}

function exitCodeOf(payload = {}) {
  const tr = payload.tool_response || payload.toolResponse;
  if (tr && typeof tr === 'object') {
    for (const k of ['exit_code', 'exitCode', 'returnCode', 'code']) {
      if (typeof tr[k] === 'number' && Number.isFinite(tr[k])) return tr[k];
    }
  }
  const combined = `${payload.error || ''}\n${(tr && tr.stderr) || ''}`;
  const m = combined.match(/Exit code (\d+)/i);
  if (m) return Number(m[1]);
  if (/command not found/i.test(combined)) return 127;
  return null;
}

function isInterrupted(payload = {}) {
  const tr = payload.tool_response || payload.toolResponse;
  if (payload.is_interrupt === true || payload.interrupted === true) return true;
  if (tr && typeof tr === 'object' && (tr.interrupted === true || tr.is_interrupt === true)) {
    return true;
  }
  const code = exitCodeOf(payload);
  if (code === 130 || code === 143) return true;
  const errStr = String(payload.error || '');
  const stderrStr = String((tr && tr.stderr) || '');
  if (/^(?:interrupted|user interrupted)|\b(?:aborted by user|cancelled by user)\b/i.test(errStr)) {
    return true;
  }
  if (/\b(?:aborted by user|cancelled by user)\b/i.test(stderrStr)) {
    return true;
  }
  return false;
}

function failed(payload = {}) {
  const hookEventName = String(payload.hook_event_name || payload.hookEventName || '');
  if (hookEventName === 'PostToolUseFailure') return true;
  if (payload.error && String(payload.error).trim().length > 0) return true;
  const tr = payload.tool_response || payload.toolResponse;
  if (tr && typeof tr === 'object') {
    if (tr.is_error === true || tr.isError === true || tr.success === false || tr.ok === false) {
      return true;
    }
  }
  const code = exitCodeOf(payload);
  if (typeof code === 'number' && code !== 0) return true;
  return false;
}

function isAdminOverrideActive(env = process.env) {
  const usesProcessEnv = env === process.env || (
    !env.THUMBGATE_FEEDBACK_DIR
    && !process.env.THUMBGATE_FEEDBACK_DIR
    && (!env.HOME || env.HOME === os.homedir())
    && (!env.USERPROFILE || env.USERPROFILE === os.homedir())
  );
  if (usesProcessEnv) {
    return adminOverride.isOverrideActive(GATE_ID);
  }
  const grantFile = path.join(resolveFeedbackDir(env), 'admin-overrides.json');
  const data = readJsonSafe(grantFile);
  const grant = data && data[GATE_ID];
  if (!grant) return false;
  const exp = Date.parse(grant.expiresAt);
  return Number.isFinite(exp) && exp > Date.now();
}

function emptyLedger(projectKey, sessionKey, now, windowMinutes) {
  return {
    version: 1,
    projectKey,
    sessionKey,
    windowMinutes,
    expiresAt: now + windowMinutes * 60_000,
    lastTestActivityAt: 0,
    testsWritten: [],
    testsRun: [],
  };
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // bounded fallback
    }
  }
}

function writeLedgerWithRetry(ledgerInfo, mutator) {
  fs.mkdirSync(ledgerInfo.dir, { recursive: true });
  let attempt = 0;
  while (true) {
    try {
      withJsonStore(ledgerInfo.file, (write) => {
        const now = Date.now();
        const raw = readJsonSafe(ledgerInfo.file);
        const cur = (raw && typeof raw === 'object' && Array.isArray(raw.testsWritten) && Array.isArray(raw.testsRun))
          ? raw
          : emptyLedger(ledgerInfo.projectKey, ledgerInfo.sessionKey, now, ledgerInfo.windowMinutes);
        const next = mutator(cur, now);
        write(next);
      });
      return true;
    } catch (err) {
      if (err && err.code === 'THUMBGATE_LEDGER_BUSY' && attempt < RETRY_BUSY_DELAYS_MS.length) {
        sleepSync(RETRY_BUSY_DELAYS_MS[attempt]);
        attempt++;
        continue;
      }
      process.stderr.write(`tdd-gate: ${err?.code === 'THUMBGATE_LEDGER_BUSY' ? 'ledger busy, skipped test proof recording' : (err?.message || 'ledger error')}\n`);
      return false;
    }
  }
}

function gcStaleLedgers(ledgerDir, activeFile, now = Date.now()) {
  try {
    const entries = fs.readdirSync(ledgerDir);
    const activeBase = path.basename(activeFile || '');
    const candidates = entries.filter((name) => /^tdd-[^/]+\.json$/i.test(name) && name !== activeBase);
    if (candidates.length === 0) return 0;

    const startOffset = Math.floor(Math.random() * candidates.length);
    const limit = Math.min(candidates.length, GC_MAX_CANDIDATES);
    let removed = 0;

    for (let k = 0; k < limit; k++) {
      const name = candidates[(startOffset + k) % candidates.length];
      const filePath = path.join(ledgerDir, name);
      try {
        withFileLedgerLock(`${filePath}.lock`, () => {
          let stat = null;
          let rawText = null;
          try {
            stat = fs.statSync(filePath);
            rawText = fs.readFileSync(filePath, 'utf8');
          } catch (err) {
            if (err && err.code === 'ENOENT') return;
            return;
          }
          let parsed = null;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            // Leave corrupt/unparseable files untouched
            return;
          }
          if (!parsed || typeof parsed !== 'object') return;
          const wmNum = Number(parsed.windowMinutes);
          const winMins = Number.isFinite(wmNum) && wmNum > 0 ? wmNum : DEFAULTS.windowMinutes;
          const expNum = Number(parsed.expiresAt);
          const expiresAt = Number.isFinite(expNum) ? expNum : 0;
          const lastNum = Number(parsed.lastTestActivityAt);
          const lastAct = Number.isFinite(lastNum) ? lastNum : 0;
          const floorByActivity = lastAct + Math.max(winMins * 2, GC_MIN_AGE_MINUTES) * 60_000;
          const floorByMtime = stat.mtimeMs + GC_MIN_AGE_MINUTES * 60_000;
          const expiryThreshold = Math.max(expiresAt, floorByActivity, floorByMtime);
          if (now > expiryThreshold) {
            try {
              fs.unlinkSync(filePath);
              removed++;
            } catch (err) {
              if (!err || err.code !== 'ENOENT') throw err;
            }
          }
        }, { waitForWriter: false });
      } catch {
        // Skip busy or unrecoverable candidate locks without blocking
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

function evaluatePre(payload = {}, options = {}) {
  const env = options.env || process.env;
  if (isDisabledFlag(env.THUMBGATE_TDD_GATE)) {
    return { deny: false, warn: false, selfProtect: false, reason: '', violatingPaths: [], violatingRawPaths: [] };
  }

  const { toolName, toolInput, rawToolInput } = normalizeToolPayload(payload);
  const entries = extractTargetEntries(toolName, toolInput, rawToolInput);
  if (entries.length === 0) {
    return { deny: false, warn: false, selfProtect: false, reason: '', violatingPaths: [], violatingRawPaths: [] };
  }

  const { cwd } = resolveCwd(payload, options, env);
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const violatingPaths = [];
  const violatingRawPaths = [];
  const ledgerFreshnessCache = new Map();
  let effectiveMode = 'block';

  for (const entry of entries) {
    const absTarget = path.isAbsolute(entry.filePath) ? entry.filePath : path.resolve(cwd, entry.filePath);
    const realTarget = existingRealPath(absTarget);

    if (isGlobalRuntimeProtectedPath(realTarget, env)) {
      return {
        deny: true,
        warn: false,
        selfProtect: true,
        reason: `[GATE:${SELF_PROTECT_GATE_ID}] Direct edits to ThumbGate runtime, ledger, lock, cache, or override files are forbidden (${entry.filePath}).`,
        violatingPaths: [realTarget],
        violatingRawPaths: [entry.filePath],
      };
    }

    const targetRepoRoot = resolveRepoRootForDir(path.dirname(realTarget));
    const cfg = loadConfig(targetRepoRoot, { ...options, cwd, env });
    if (!cfg.enabled) continue;

    if (isRepoConfigProtectedPath(realTarget, targetRepoRoot)) {
      return {
        deny: true,
        warn: false,
        selfProtect: true,
        reason: `[GATE:${SELF_PROTECT_GATE_ID}] Direct edits to active ThumbGate TDD gate configuration are forbidden (${entry.filePath}).`,
        violatingPaths: [realTarget],
        violatingRawPaths: [entry.filePath],
      };
    }

    if (isEnabledFlag(env.THUMBGATE_HOTFIX_BYPASS)) continue;
    if (!isSourceFile(realTarget, targetRepoRoot)) continue;

    const ledgerInfo = ledgerFilePath(payload, targetRepoRoot, { cwd, env });
    let isFresh = ledgerFreshnessCache.get(ledgerInfo.file);
    if (isFresh === undefined) {
      const ledgerData = readJsonSafe(ledgerInfo.file);
      const lastAct = Number(ledgerData?.lastTestActivityAt || 0);
      isFresh = Number.isFinite(lastAct) && lastAct > 0 && (now - lastAct) <= cfg.windowMinutes * 60_000;
      ledgerFreshnessCache.set(ledgerInfo.file, isFresh);
    }

    if (!isFresh) {
      violatingPaths.push(realTarget);
      violatingRawPaths.push(entry.filePath);
      if (cfg.mode === 'warn') effectiveMode = 'warn';
    }
  }

  if (violatingPaths.length === 0) {
    return { deny: false, warn: false, selfProtect: false, reason: '', violatingPaths: [], violatingRawPaths: [] };
  }

  const uniqueRealPaths = [...new Set(violatingPaths)];
  const uniqueRawPaths = [...new Set(violatingRawPaths)];
  const fileSummary = uniqueRawPaths.slice(0, 3).join(', ');
  const baseMsg = `[GATE:${GATE_ID}] TDD gate (Red before Green): write or run a test before editing production source (${fileSummary}).`;

  if (effectiveMode === 'warn' || isAdminOverrideActive(env)) {
    return {
      deny: false,
      warn: true,
      selfProtect: false,
      reason: baseMsg,
      violatingPaths: uniqueRealPaths,
      violatingRawPaths: uniqueRawPaths,
    };
  }

  return {
    deny: true,
    warn: false,
    selfProtect: false,
    reason: baseMsg,
    violatingPaths: uniqueRealPaths,
    violatingRawPaths: uniqueRawPaths,
  };
}

function recordPost(payload = {}, options = {}) {
  const env = options.env || process.env;
  if (isDisabledFlag(env.THUMBGATE_TDD_GATE)) {
    return { recorded: false };
  }
  if (isInterrupted(payload)) {
    return { recorded: false, interrupted: true };
  }

  const { toolName, toolInput, rawToolInput, hookEventName } = normalizeToolPayload(payload);
  const { cwd, explicitCwdProvided } = resolveCwd(payload, options, env);

  if (hookEventName !== 'PostToolUseFailure' && !failed(payload)) {
    const entries = extractTargetEntries(toolName, toolInput, rawToolInput);
    if (entries.length > 0) {
      const grouped = new Map();
      for (const entry of entries) {
        if (!entry.nonNoop) continue;
        const absTarget = path.isAbsolute(entry.filePath) ? entry.filePath : path.resolve(cwd, entry.filePath);
        const realTarget = existingRealPath(absTarget);
        const targetRepoRoot = resolveRepoRootForDir(path.dirname(realTarget));
        if (!targetRepoRoot) continue;
        const cfg = loadConfig(targetRepoRoot, { ...options, cwd, env });
        if (!cfg.enabled) continue;
        if (!isTestFile(realTarget, targetRepoRoot)) continue;

        const info = ledgerFilePath(payload, targetRepoRoot, { cwd, env });
        if (!grouped.has(info.file)) {
          grouped.set(info.file, { ...info, windowMinutes: cfg.windowMinutes, paths: [] });
        }
        const rel = toPosixRelPath(realTarget, targetRepoRoot) || entry.filePath;
        grouped.get(info.file).paths.push(rel);
      }

      let anyRecorded = false;
      let lastLedger = null;
      for (const info of grouped.values()) {
        const ok = writeLedgerWithRetry(info, (cur, now) => {
          const added = info.paths.map((p) => ({ path: p, at: now }));
          const testsWritten = [...cur.testsWritten, ...added].slice(-MAX_LEDGER_ENTRIES);
          return {
            ...cur,
            version: 1,
            projectKey: info.projectKey,
            sessionKey: info.sessionKey,
            windowMinutes: info.windowMinutes,
            expiresAt: now + info.windowMinutes * 60_000,
            lastTestActivityAt: now,
            testsWritten,
          };
        });
        if (ok) {
          anyRecorded = true;
          lastLedger = info;
        }
      }
      if (lastLedger) {
        gcStaleLedgers(lastLedger.dir, lastLedger.file);
      }
      return { recorded: anyRecorded, kind: 'testsWritten' };
    }
  }

  if (toolName === 'Bash') {
    const cmd = firstNonEmptyString([toolInput, rawToolInput], ['command', 'cmd']) || '';
    const isFailure = failed(payload);
    const code = exitCodeOf(payload);
    const parsed = parseTestCommand(cmd, { isFailure, exitCode: code, cwd, env });
    if (!parsed.matched) return { recorded: false };

    const grouped = new Map();
    for (const match of parsed.matches) {
      const targetRepoRoot = resolveBashRepoRoot(match, cwd, explicitCwdProvided, env);
      if (!targetRepoRoot) continue;
      const cfg = loadConfig(targetRepoRoot, { ...options, cwd, env });
      if (!cfg.enabled) continue;

      const info = ledgerFilePath(payload, targetRepoRoot, { cwd, env });
      if (!grouped.has(info.file)) {
        grouped.set(info.file, { ...info, windowMinutes: cfg.windowMinutes, items: [] });
      }
      grouped.get(info.file).items.push({ command: match.unwrappedSegment, failed: isFailure });
    }

    let anyRecorded = false;
    let lastLedger = null;
    for (const info of grouped.values()) {
      const ok = writeLedgerWithRetry(info, (cur, now) => {
        const added = info.items.map((it) => ({ command: it.command, failed: it.failed, at: now }));
        const testsRun = [...cur.testsRun, ...added].slice(-MAX_LEDGER_ENTRIES);
        return {
          ...cur,
          version: 1,
          projectKey: info.projectKey,
          sessionKey: info.sessionKey,
          windowMinutes: info.windowMinutes,
          expiresAt: now + info.windowMinutes * 60_000,
          lastTestActivityAt: now,
          testsRun,
        };
      });
      if (ok) {
        anyRecorded = true;
        lastLedger = info;
      }
    }
    if (lastLedger) {
      gcStaleLedgers(lastLedger.dir, lastLedger.file);
    }
    return { recorded: anyRecorded, kind: 'testsRun' };
  }

  return { recorded: false };
}

function buildOverridePayload(payload, toolName, toolInput, rawToolInput, r) {
  const mergedInput = { ...rawToolInput, ...toolInput };
  const overridePayload = {
    ...payload,
    tool_name: toolName,
    tool_input: mergedInput,
  };

  if (toolName === 'MultiEdit') {
    delete mergedInput.command;
    delete mergedInput.cmd;
    delete mergedInput.file_path;
    delete mergedInput.path;
    delete mergedInput.url;
    mergedInput.files = r.violatingPaths;
  } else if (toolName === 'NotebookEdit') {
    if (r.violatingRawPaths.length === 1 && !mergedInput.file_path) {
      mergedInput.file_path = r.violatingRawPaths[0];
    }
  } else if (toolName === 'Edit' || toolName === 'Write') {
    if (!mergedInput.file_path && r.violatingRawPaths.length > 0) {
      mergedInput.file_path = r.violatingRawPaths[0];
    }
  }

  return overridePayload;
}

function main(mode, options = {}) {
  const env = options.env || process.env;
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{}\n');
    return;
  }
  if (!raw.trim()) {
    process.stdout.write('{}\n');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  try {
    if (mode === 'pre') {
      const r = evaluatePre(payload, { ...options, env });
      if (r.deny) {
        const denyObj = {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: r.reason,
          },
        };
        const denyStr = JSON.stringify(denyObj);
        if (r.selfProtect) {
          process.stdout.write(`${denyStr}\n`);
          return;
        }
        const { toolName, toolInput, rawToolInput } = normalizeToolPayload(payload);
        const overridePayload = buildOverridePayload(payload, toolName, toolInput, rawToolInput, r);
        const out = adminOverride.dashboard.applyPersonOverrides(denyStr, overridePayload, env);
        process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
        return;
      }
      if (r.warn) {
        process.stdout.write(`${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: r.reason,
          },
        })}\n`);
        return;
      }
      process.stdout.write('{}\n');
      return;
    }

    if (mode === 'post') {
      recordPost(payload, { ...options, env });
      process.stdout.write('{}\n');
      return;
    }

    process.stdout.write('{}\n');
  } catch (err) {
    process.stderr.write(`tdd-gate error (failing open): ${err && err.message ? err.message : String(err)}\n`);
    process.stdout.write('{}\n');
  }
}

if (require.main === module) {
  main(process.argv[2]);
}

module.exports = {
  GATE_ID,
  SELF_PROTECT_GATE_ID,
  DEFAULTS,
  existingRealPath,
  deepestExistingDir,
  resolveCwd,
  resolveRepoRootForDir,
  loadConfig,
  sessionLedgerId,
  ledgerFilePath,
  firstNonEmptyString,
  isChangedEditPayload,
  normalizeToolPayload,
  extractTargetEntries,
  isGlobalRuntimeProtectedPath,
  isRepoConfigProtectedPath,
  toPosixRelPath,
  isExplicitTestFilename,
  isTestFile,
  isSourceFile,
  lexTopLevelShell,
  tokenizeShellArgs,
  isBenignSetup,
  parseTestCommand,
  resolveBashRepoRoot,
  exitCodeOf,
  isInterrupted,
  failed,
  isAdminOverrideActive,
  gcStaleLedgers,
  evaluatePre,
  recordPost,
  main,
};
