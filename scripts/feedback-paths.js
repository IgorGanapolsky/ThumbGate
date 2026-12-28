#!/usr/bin/env node
'use strict';

const { tenantDataScope, assertScopedDataPath } = require('./feedback-scope');

const fs = require('fs');
const os = require('os');
const path = require('path');

const PROJECT_ROOT = path.join(__dirname, '..');
const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir() || '';

function buildFeedbackPathsFromDir(dirPath) {
  const paths = {
    FEEDBACK_DIR: dirPath,
    FEEDBACK_LOG_PATH: path.join(dirPath, 'feedback-log.jsonl'),
    DIAGNOSTIC_LOG_PATH: path.join(dirPath, 'diagnostic-log.jsonl'),
    MEMORY_LOG_PATH: path.join(dirPath, 'memory-log.jsonl'),
    REJECTION_LEDGER_PATH: path.join(dirPath, 'rejection-ledger.jsonl'),
    SUMMARY_PATH: path.join(dirPath, 'feedback-summary.json'),
    PREVENTION_RULES_PATH: path.join(dirPath, 'prevention-rules.md'),
  };
  if (tenantDataScope()) for (const value of Object.values(paths)) assertScopedDataPath(value);
  return paths;
}

function uniquePaths(paths = []) {
  const seen = new Set();
  const unique = [];

  for (const candidate of paths) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    unique.push(candidate);
  }

  return unique;
}

function dirExists(dirPath) {
  try {
    return Boolean(dirPath && fs.existsSync(dirPath));
  } catch {
    return false;
  }
}

function getHomeDir(options = {}) {
  const env = options.env || process.env;
  return options.home || env.HOME || env.USERPROFILE || HOME;
}

function normalizeDir(dirPath) {
  if (!dirPath) return null;
  try {
    return path.resolve(String(dirPath));
  } catch {
    return null;
  }
}

function isWithinDir(candidate, parent) {
  const normalizedCandidate = normalizeDir(candidate);
  const normalizedParent = normalizeDir(parent);
  if (!normalizedCandidate || !normalizedParent) return false;
  const relative = path.relative(normalizedParent, normalizedCandidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function getRuntimeDir(options = {}) {
  return path.join(getHomeDir(options), '.thumbgate', 'runtime');
}

function getActiveProjectStatePath(options = {}) {
  return path.join(getRuntimeDir(options), 'active-project.json');
}

// A folder the person deleted is not a project. macOS keeps a running shell's cwd pointing at the folder after it
// moves to ~/.Trash, so a session started in ~/workspace/iphone reads as ~/.Trash/iphone once that folder is trashed.
const TRASH_SEGMENTS = [
  ['.Trash'],
  ['.Trashes'],
  ['.local', 'share', 'Trash'],
  ['$Recycle.Bin'],
];

function isTrashedDir(dirPath) {
  const normalizedDir = normalizeDir(dirPath);
  if (!normalizedDir) return false;
  const parts = normalizedDir.split(/[\\/]+/).filter(Boolean);
  return TRASH_SEGMENTS.some((segment) => parts.some((_, i) => segment.every((name, j) => parts[i + j] === name)));
}

function isTransientProjectDir(dirPath, options = {}) {
  const normalizedDir = normalizeDir(dirPath);
  if (!normalizedDir) return true;
  if (!dirExists(normalizedDir)) return true;
  if (isTrashedDir(normalizedDir)) return true;

  // MCP hosts and desktop launchers commonly start global servers from `/` or
  // the user's home directory. Those are launcher contexts, not projects. If
  // they win resolution they create `projects/default` / `~/.thumbgate` split
  // stores and make the same lesson corpus depend on which client started the
  // process. A durable active-project state is a better signal.
  if (normalizedDir === path.parse(normalizedDir).root) return true;
  const homeDir = normalizeDir(getHomeDir(options));
  if (homeDir && normalizedDir === homeDir) return true;

  const runtimeDir = getRuntimeDir(options);
  if (isWithinDir(normalizedDir, runtimeDir)) return true;

  return normalizedDir.includes(`${path.sep}.npm${path.sep}_npx${path.sep}`)
    || /thumbgate-published-cli-/i.test(normalizedDir);
}

function readActiveProjectState(options = {}) {
  const statePath = getActiveProjectStatePath(options);
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || !parsed.projectDir) return null;
    if (isTransientProjectDir(parsed.projectDir, options)) return null;
    return {
      ...parsed,
      projectDir: normalizeDir(parsed.projectDir),
    };
  } catch {
    return null;
  }
}

/**
 * The folder the session is working in, as hooks last saw it (CLAUDE_PROJECT_DIR, else the active project state).
 * An MCP server started somewhere else uses it so what it saves lands where the hook looks.
 */
function sessionWorkingDir() {
  const fromEnv = process.env.CLAUDE_PROJECT_DIR;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  try {
    const state = readActiveProjectState({});
    const dir = state && (state.sessionDir || state.projectDir);
    return dir && fs.existsSync(dir) ? dir : null;
  } catch { return null; }
}

// Hooks get the agent's real working folder on every call; MCP servers are often started from
// the home folder and fall back to the stored active project. Keep that record current so a
// capture lands in the repo the agent is working in, not the last folder `init` ran in
// (2026-11-30 report: feedback filed under "qoder").
function findGitRoot(startDir) {
  let dir = normalizeDir(startDir);
  while (dir) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function noteActiveProject(cwd, options = {}) {
  try {
    const env = options.env || process.env;
    if (!cwd || env.THUMBGATE_NO_ACTIVE_PROJECT === '1' || env.THUMBGATE_PROJECT_DIR) return null;
    const root = findGitRoot(cwd);
    if (!root || isTransientProjectDir(root, options)) return null;
    const current = readActiveProjectState(options);
    const sessionDir = normalizeDir(env.CLAUDE_PROJECT_DIR || cwd);
    // Same project and folder: refresh the timestamp (at most every 5 minutes) so a long session stays fresh.
    const age = current ? Date.now() - Date.parse(current.updatedAt || '') : Infinity;
    if (current && current.projectDir === root && current.sessionDir === sessionDir && age >= 0 && age < 5 * 60 * 1000) return current;
    return writeActiveProjectState(root, { ...options, sessionDir });
  } catch {
    return null;
  }
}

function writeActiveProjectState(projectDir, options = {}) {
  const normalizedDir = normalizeDir(projectDir);
  if (isTransientProjectDir(normalizedDir, options)) return null;

  const payload = {
    projectDir: normalizedDir,
    projectName: path.basename(normalizedDir) || 'default',
    ...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
    updatedAt: new Date().toISOString(),
  };

  const statePath = getActiveProjectStatePath(options);
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(payload, null, 2));
  return payload;
}

function resolveProjectDir(options = {}) {
  const env = options.env || process.env;
  const stored = options.includeStored === false ? null : readActiveProjectState(options);
  // An injected cwd is authoritative for callers that resolve on behalf of a
  // different process. Mixing in this Node process's cwd can silently route a
  // global launcher back into ThumbGate's own checkout during diagnostics.
  const cwdCandidates = uniquePaths(options.cwd
    ? [options.cwd]
    : [env.PWD, process.cwd()]);
  const isTransientExecution = cwdCandidates.length > 0
    && cwdCandidates.every((candidate) => isTransientProjectDir(candidate, options));
  const candidates = uniquePaths([
    options.projectDir,
    env.THUMBGATE_PROJECT_DIR,
    env.CLAUDE_PROJECT_DIR,
    isTransientExecution && stored && stored.projectDir,
    // npm sets INIT_CWD to the folder npm ran in; an injected cwd still wins over it (see above).
    options.cwd ? null : env.INIT_CWD,
    ...cwdCandidates,
    !isTransientExecution && stored && stored.projectDir,
  ]);

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!isTransientProjectDir(candidate, options)) {
      return normalizeDir(candidate);
    }
  }

  // Nothing real to use: never fall back to a deleted folder. The home folder reads as "not a project".
  const fallback = normalizeDir(options.cwd || env.PWD || PROJECT_ROOT) || PROJECT_ROOT;
  if (isTrashedDir(fallback) || !dirExists(fallback)) return normalizeDir(getHomeDir(options)) || PROJECT_ROOT;
  return fallback;
}

function getProjectName(cwd = process.cwd()) {
  return path.basename(cwd || PROJECT_ROOT) || 'default';
}

function hasDirectProjectScope(options = {}) {
  const env = options.env || process.env;
  return Boolean(
    options.explicitProjectDir
    || env.THUMBGATE_PROJECT_DIR
    || env.CLAUDE_PROJECT_DIR
  );
}

function hasExplicitProjectScope(options = {}) {
  return Boolean(hasDirectProjectScope(options) || readActiveProjectState(options));
}

function getExplicitFeedbackDir(options = {}) {
  const env = options.env || process.env;
  if (options.feedbackDir) return options.feedbackDir;
  if (options.skipExplicitFeedbackDir) return null;
  // An explicit storage root is the strongest storage instruction. Project
  // metadata may still identify the project, but it must not redirect writes
  // out of an isolated test/runtime directory.
  if (env.THUMBGATE_FEEDBACK_DIR) {
    return env.THUMBGATE_FEEDBACK_DIR;
  }
  if (env.RAILWAY_VOLUME_MOUNT_PATH) {
    return path.join(env.RAILWAY_VOLUME_MOUNT_PATH, 'feedback');
  }
  return null;
}

function getThumbgateFeedbackDir(options = {}) {
  const projectDir = resolveProjectDir(options);
  return path.join(projectDir, '.thumbgate');
}

function getFallbackFeedbackDir(options = {}) {
  const env = options.env || process.env;
  if (env._TEST_THUMBGATE_FALLBACK_FEEDBACK_DIR) return env._TEST_THUMBGATE_FALLBACK_FEEDBACK_DIR;
  if (env.THUMBGATE_FALLBACK_FEEDBACK_DIR) return env.THUMBGATE_FALLBACK_FEEDBACK_DIR;
  const projectDir = resolveProjectDir(options);
  return path.join(projectDir, '.thumbgate-compat');
}

function getLegacyFeedbackDir(options = {}) {
  const env = options.env || process.env;
  if (env._TEST_LEGACY_FEEDBACK_DIR) return env._TEST_LEGACY_FEEDBACK_DIR;
  if (env.THUMBGATE_LEGACY_FEEDBACK_DIR) return env.THUMBGATE_LEGACY_FEEDBACK_DIR;
  const projectDir = resolveProjectDir(options);
  return path.join(projectDir, '.claude', 'memory', 'feedback');
}

function getGlobalFeedbackDir(options = {}) {
  const projectDir = resolveProjectDir(options);
  return path.join(getHomeDir(options), '.thumbgate', 'projects', getProjectName(projectDir));
}

function resolveFeedbackDir(options = {}) {
  const scope = tenantDataScope();
  if (scope) return options.feedbackDir ? assertScopedDataPath(options.feedbackDir) : assertScopedDataPath(scope.feedbackDir);
  const explicit = getExplicitFeedbackDir(options);
  if (explicit) return explicit;

  const localThumbgate = getThumbgateFeedbackDir(options);
  if (dirExists(localThumbgate)) return localThumbgate;

  const localFallback = getFallbackFeedbackDir(options);
  if (dirExists(localFallback)) return localFallback;

  const localLegacy = getLegacyFeedbackDir(options);
  if (dirExists(localLegacy)) return localLegacy;

  // Existing installations may only have the pre-1.31 basename-scoped store.
  // Preserve that corpus instead of silently switching to an empty directory.
  // New projects never create this legacy global shape, so same-basename
  // projects remain isolated going forward.
  const globalLegacy = getGlobalFeedbackDir(options);
  if (dirExists(globalLegacy)) return globalLegacy;

  const projectDir = resolveProjectDir(options);
  // New real projects select their collision-free local store before it is
  // created, preventing the old first-write flip from global to local.
  if (!isTransientProjectDir(projectDir, options)) return localThumbgate;

  return globalLegacy;
}

function getFeedbackPaths(options = {}) {
  return buildFeedbackPathsFromDir(resolveFeedbackDir(options));
}

function listFallbackFeedbackDirs(options = {}) {
  if (tenantDataScope()) return [];
  const activeDir = path.resolve(resolveFeedbackDir(options));
  return uniquePaths([
    getFallbackFeedbackDir(options),
    getLegacyFeedbackDir(options),
  ]).filter((dirPath) => path.resolve(dirPath) !== activeDir);
}

function listFeedbackArtifactPaths(fileName, options = {}) {
  if (!fileName) return [];
  const activeDir = resolveFeedbackDir(options);
  return uniquePaths([
    path.join(activeDir, fileName),
    ...listFallbackFeedbackDirs(options).map((dirPath) => path.join(dirPath, fileName)),
  ]);
}

function resolveFallbackArtifactPath(fileName, options = {}) {
  const fallbackPaths = listFallbackFeedbackDirs(options).map((dirPath) => path.join(dirPath, fileName));
  for (const candidate of fallbackPaths) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return fallbackPaths[0] || null;
}

// Tag-routed stores (opt-in). An MCP server started from the home folder files a capture under the project the
// last hook touched (recentHookProjectDir), while search_lessons reads the server's own folder. A caller that is
// not that hooked session (a cloud agent reaching the desktop MCP) then writes lessons where its own searches
// never look, and into whichever repo happened to be open. A route pins captures and tag searches carrying a
// listed tag to one project folder, for both the store and the project key, so they always meet.
//
// Config: THUMBGATE_STORE_ROUTES (JSON) or ~/.thumbgate/store-routes.json
//   { "routes": [ { "tags": ["personal"], "projectDir": "/abs/folder" } ] }
// The first route sharing any tag wins. A route whose projectDir is not an existing absolute folder is ignored.
// `"ownerCorrections": true` on a route says the owner relays their own corrections through agents with these tags
// (a project thread passing on what they wrote): a capture_feedback call on that route marked reviewOrigin "human"
// then counts as the owner's thumb, tagged owner-relayed. Only the owner's own config file can say this; a caller's
// claim alone cannot (owner decision, 2 Dec 2026).
function readStoreRoutesConfig(env) {
  if (env.THUMBGATE_STORE_ROUTES) return JSON.parse(env.THUMBGATE_STORE_ROUTES);
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const file = path.join(home, '.thumbgate', 'store-routes.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function loadStoreRoutes(options = {}) {
  const env = options.env || process.env;
  let config;
  try { config = readStoreRoutesConfig(env); } catch { return []; }
  const routes = config && Array.isArray(config.routes) ? config.routes : [];
  return routes
    .filter((r) => r && Array.isArray(r.tags) && r.tags.length && typeof r.projectDir === 'string')
    .filter((r) => path.isAbsolute(r.projectDir) && fs.existsSync(r.projectDir) && fs.statSync(r.projectDir).isDirectory())
    .map((r) => ({ tags: r.tags.map(String), projectDir: path.resolve(r.projectDir), ownerCorrections: r.ownerCorrections === true }));
}

function routeEntryForTags(tags, options = {}) {
  if (!Array.isArray(tags) || !tags.length) return null;
  const wanted = new Set(tags.map(String));
  return loadStoreRoutes(options).find((r) => r.tags.some((t) => wanted.has(t))) || null;
}

function routeForTags(tags, options = {}) {
  const route = routeEntryForTags(tags, options);
  return route ? route.projectDir : null;
}

// `thumbgate init` keeps ThumbGate's local state (.thumbgate/: database, logs, install id) out of
// git. 2026-11-30 user report: in a new repo with no .gitignore, those files ended up staged.

const IGNORE_LINE = '.thumbgate/';
const COVERING_LINES = new Set(['.thumbgate', '.thumbgate/', '/.thumbgate', '/.thumbgate/', '.thumbgate/*', '/.thumbgate/*', '.thumbgate/**']);

function isGitWorkTree(dir) {
  try {
    return require('child_process').execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    }).trim() === 'true';
  } catch {
    return false;
  }
}

function ensureThumbgateIgnored(dir, { isGitRepo = isGitWorkTree } = {}) {
  const gitignorePath = path.join(dir, '.gitignore');
  const exists = fs.existsSync(gitignorePath);
  if (!exists && !isGitRepo(dir)) return { changed: false, reason: 'not-a-git-repo' };
  const current = exists ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const covered = current.split(/\r?\n/).some((line) => COVERING_LINES.has(line.trim()));
  if (covered) return { changed: false, reason: 'already-ignored' };
  const lead = current ? (current.endsWith('\n') ? '\n' : '\n\n') : '';
  fs.appendFileSync(gitignorePath, `${lead}# ThumbGate local state (database, logs, install id)\n${IGNORE_LINE}\n`);
  return { changed: true, created: !exists, path: gitignorePath };
}

const STORE_SIZE_CAP_BYTES = 200 * 1024 * 1024;

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Measure a ThumbGate store, stopping once it exceeds the cap or file limit so a huge store is not walked in full.
 * 23 Dec 2026 field report: a store reached 2.9 GB in 42,633 files. This only reads: nothing is deleted or moved.
 * @returns {{bytes: number, files: number, overCap: boolean, truncated: boolean}}
 */
function measureStore(dir, { capBytes = STORE_SIZE_CAP_BYTES, maxFiles = 200000 } = {}) {
  let bytes = 0;
  let files = 0;
  let truncated = false;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { stack.push(full); continue; }
      if (!entry.isFile()) continue;
      try { bytes += fs.statSync(full).size; files += 1; } catch { /* a file that vanished is not counted */ }
      if (bytes > capBytes || files >= maxFiles) {
        if (files >= maxFiles || i + 1 < entries.length || stack.length > 0) truncated = true;
        stack.length = 0;
        break;
      }
    }
  }
  return { bytes, files, overCap: bytes > capBytes, truncated };
}

/** Measure a store and build its doctor warning in one pass (never deletes). */
function storeSizeReport(dir, options = {}) {
  const usage = measureStore(dir, options);
  const cap = Math.round((options.capBytes || STORE_SIZE_CAP_BYTES) / (1024 * 1024));
  const compactCmd = `\`thumbgate compact --dir=${shellSingleQuote(dir)}\` (add \`--apply\` to archive)`;
  let note = null;
  if (usage.overCap) {
    const mb = Math.round(usage.bytes / (1024 * 1024));
    note = `Store size: ${usage.truncated ? 'over ' : ''}${mb} MB in ${usage.truncated ? 'over ' : ''}${usage.files} files at ${dir}, above the ${cap} MB guide. Nothing is deleted automatically; ${compactCmd} archives old lessons to gzip.`;
  } else if (usage.truncated) {
    const mb = Math.round(usage.bytes / (1024 * 1024));
    note = `Store size: stopped counting after ${usage.files} files (${mb} MB seen so far) at ${dir}, so total size against the ${cap} MB guide could not be confirmed. Nothing is deleted automatically; ${compactCmd} checks or archives old lessons to gzip.`;
  }
  return { dir, ...usage, note };
}

/** A doctor line when the store is over the cap or truncated at the file limit, else null. Never deletes. */
function storeSizeNote(dir, options = {}) {
  return storeSizeReport(dir, options).note;
}

module.exports = {
  measureStore,
  storeSizeReport,
  storeSizeNote,
  STORE_SIZE_CAP_BYTES,
  sessionWorkingDir,
  loadStoreRoutes,
  routeForTags,
  routeEntryForTags,
  PROJECT_ROOT,
  HOME,
  buildFeedbackPathsFromDir,
  getActiveProjectStatePath,
  getFeedbackPaths,
  getGlobalFeedbackDir,
  getHomeDir,
  getLegacyFeedbackDir,
  getFallbackFeedbackDir,
  getRuntimeDir,
  getThumbgateFeedbackDir,
  hasDirectProjectScope,
  hasExplicitProjectScope,
  readActiveProjectState,
  listFallbackFeedbackDirs,
  isTrashedDir,
  listFeedbackArtifactPaths,
  resolveProjectDir,
  resolveFallbackArtifactPath,
  resolveFeedbackDir,
  writeActiveProjectState,
  noteActiveProject,
  ensureThumbgateIgnored,
};
