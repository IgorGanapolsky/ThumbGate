'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const KEY_RE = /^(?:(?:repo|local|legacy)_[a-f0-9]{64}|unassigned)$/;
const REPO_ROOT_HASH_RE = /^[a-f0-9]{64}$/;
const UNASSIGNED = Object.freeze({ projectKey: 'unassigned', projectName: 'Unassigned (before project tracking)', identitySource: 'unassigned' });
const hash = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const validProjectKey = (value) => typeof value === 'string' && KEY_RE.test(value);
const validRepoRootHash = (value) => typeof value === 'string' && REPO_ROOT_HASH_RE.test(value);
function invalid(message) { const error = new Error(message); error.statusCode = 400; return error; }
function safeProjectName(value, fallback = 'Project') {
  const name = String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name || /[@\\]|:\/\/|(?:^|\s)\//.test(name)) return fallback;
  return name.slice(0, 120);
}
function canonicalRemote(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let raw = value.trim();
  if (!raw.includes('://') && /^(?:[^@/:]+@)?[^/:]+:.+/.test(raw)) {
    raw = 'ssh://' + raw.replace(/^((?:[^@/:]+@)?[^/:]+):/, '$1/');
  }
  try {
    const url = new URL(raw);
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol) || !url.hostname) return null;
    const host = url.hostname.toLowerCase();
    const port = url.port && !((url.protocol === 'ssh:' && url.port === '22') || (url.protocol === 'git:' && url.port === '9418')) ? ':' + url.port : '';
    let repo = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    if (!repo || repo.split('/').some((part) => !part || part === '..' || part === '.')) return null;
    if (host === 'github.com') repo = repo.toLowerCase();
    return `${host}${port}/${repo}`;
  } catch { return null; }
}
function projectFromRemote(remote, name) {
  const canonical = canonicalRemote(remote);
  if (!canonical) throw invalid('Invalid project remote');
  return { projectKey: `repo_${hash(canonical)}`, projectName: safeProjectName(name, canonical.split('/').slice(1).join('/')), identitySource: 'remote' };
}
// The platform UUID cache is bound to its own file: the binding hashes the host name with the file's
// device and inode, so any copy of it (another Mac, a restored backup, a synced home folder) is a new
// file with a new inode, misses, and the caller asks ioreg again and rewrites it.
function platformUuidBinding(stat) {
  return hash(`${os.hostname()}:${stat.dev}:${stat.ino}`);
}
function readPlatformUuidCache(file) {
  const [id, bound] = fs.readFileSync(file, 'utf8').trim().split(/\s+/);
  if (!/^[0-9A-Fa-f-]{36}$/.test(id || '') || !bound) return null;
  return bound === platformUuidBinding(fs.statSync(file)) ? id : null;
}
function writePlatformUuidCache(file, id) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${id}\n`, { mode: 0o600 }); // create it first: the binding needs its inode
  fs.writeFileSync(file, `${id} ${platformUuidBinding(fs.statSync(file))}\n`, { mode: 0o600 }); // rewrite in place, same inode
}
function machineIdentity(options = {}) {
  if (options.machineId) return String(options.machineId);
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try { const id = fs.readFileSync(file, 'utf8').trim(); if (id) return id; } catch { /* OS dependent */ }
  }
  if (process.platform === 'darwin') {
    // The hardware UUID never changes, and every hook is a new process: read ioreg once, then the cached copy.
    const cached = path.join(os.homedir(), '.thumbgate', 'cache', 'platform-uuid');
    try { const id = readPlatformUuidCache(cached); if (id) return id; } catch { /* first lookup */ }
    try {
      const match = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 1500 }).match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (match) {
        try { fs.mkdirSync(path.dirname(cached), { recursive: true }); writePlatformUuidCache(cached, match[1]); } catch { /* cache is optional */ }
        return match[1];
      }
    } catch { /* fallback below */ }
  }
  const file = options.machineIdPath || path.join(os.homedir(), '.thumbgate', 'machine-id');
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { /* first local resolution */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.writeFileSync(file, crypto.randomUUID(), { flag: 'wx', mode: 0o600 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  return fs.readFileSync(file, 'utf8').trim();
}
function git(cwd, args) {
  try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } // NOSONAR: read-only git lookup with fixed argv and no shell; git comes from PATH on purpose
}
const localProjectCache = new Map();
// A long-lived process (scripts/gate-check-warm.js) calls this before each request: the in-memory
// stamp covers only the repository's own config, while a new process would also re-check global
// git config and GIT_CONFIG_* through the disk cache's stamp.
function clearLocalProjectCache() {
  localProjectCache.clear();
}
// Fingerprint of the git config that decides identity (remotes, worktree link). A changed remote changes the stamp, so a stale entry is never served.
function gitConfigStamp(cwd) {
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGit = path.join(dir, '.git');
    try {
      const stat = fs.statSync(dotGit);
      let gitDir = dotGit;
      const parts = [];
      if (stat.isFile()) {
        const match = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m);
        if (!match) return null;
        gitDir = path.resolve(dir, match[1].trim());
        parts.push(`${dotGit}:${stat.mtimeMs}`);
      }
      let common = gitDir;
      try { common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch { /* not a linked worktree */ }
      const config = fs.statSync(path.join(common, 'config'));
      parts.push(`${gitDir}`, `${common}:${config.mtimeMs}:${config.size}`);
      return parts.join('|');
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}
// Each resolution spawns up to four git processes; tool calls and audit events resolve on every event, so memoize per cwd.
function resolveLocalProject(cwd = process.cwd(), options = {}) {
  const stamp = gitConfigStamp(cwd);
  if (!stamp) return resolveLocalProjectUncached(cwd, options);
  const key = `${path.resolve(cwd)}\0${options.machineId || ''}\0${options.machineIdPath || ''}`;
  const hit = localProjectCache.get(key) || diskIdentityCacheGet(key, stamp);
  if (hit && hit.stamp === stamp) {
    localProjectCache.set(key, hit);
    return { ...hit.value };
  }
  const value = resolveLocalProjectUncached(cwd, options);
  localProjectCache.set(key, { stamp, value });
  diskIdentityCacheSet(key, { stamp, value });
  return { ...value };
}
// Each hook is its own short-lived process, so the in-memory cache above starts empty on every
// tool call and paid four git spawns (about 14 ms) each time. The same stamped entries are kept in
// one small file so the next process can reuse them. A changed remote or worktree link changes the
// stamp, and the entry is recomputed.
const DISK_IDENTITY_CACHE_MAX = 64;
let diskIdentityCache = null;
function diskIdentityCachePath() {
  return path.join(os.homedir(), '.thumbgate', 'cache', 'project-identity.json');
}
function diskIdentityCacheEnabled() {
  return process.env.THUMBGATE_IDENTITY_DISK_CACHE !== '0';
}
function loadDiskIdentityCache() {
  if (diskIdentityCache) return diskIdentityCache;
  diskIdentityCache = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(diskIdentityCachePath(), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) diskIdentityCache = parsed;
  } catch { /* first run or unreadable cache: resolve with git */ }
  return diskIdentityCache;
}
// The remote can also come from global git config (url.<base>.insteadOf) or an included file.
// Global config files and their static include graph ([include], [includeIf "gitdir:..."],
// [includeIf "hasconfig:remote..."]) join the stamp with mtime, size and a content hash so any edit
// to an included file invalidates the cache immediately. Dynamic or unknown conditions (such as
// onbranch:), deep/cyclic graphs, or oversized configs fail closed (return null) and ask git again.
function globalGitConfigFiles() {
  const home = os.homedir();
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [process.env.GIT_CONFIG_GLOBAL || path.join(home, '.gitconfig'), path.join(xdg, 'git', 'config')];
}
const MAX_CONFIG_BYTES = 262144;
const MAX_INCLUDE_DEPTH = 4;
const SAFE_INCLUDEIF_COND = /^(?:gitdir(?:\/i)?:|hasconfig:remote\.)/i;
function resolveIncludePath(rawPath, fromFile) {
  let target = String(rawPath || '').trim();
  if (!target || target.endsWith('\\')) return null;
  if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith('\'') && target.endsWith('\''))) {
    target = target.slice(1, -1);
  }
  if (!target || target.includes('\n')) return null;
  if (target === '~') return os.homedir();
  if (target.startsWith('~/') || target.startsWith('~\\')) return path.join(os.homedir(), target.slice(2));
  return path.isAbsolute(target) ? target : path.resolve(path.dirname(fromFile), target);
}
function fingerprintGitConfig(file, parts, seen = new Set(), depth = 0) {
  if (depth > MAX_INCLUDE_DEPTH) return false;
  const resolved = path.resolve(file);
  if (seen.has(resolved)) return true;
  seen.add(resolved);
  let stat;
  try { stat = fs.statSync(resolved); } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) { parts.push(`${resolved}:none`); return true; }
    return false;
  }
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return false;
  let content;
  try { content = fs.readFileSync(resolved, 'utf8'); } catch { return false; }
  const digest = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
  parts.push(`${resolved}:${stat.mtimeMs}:${stat.size}:${digest}`);
  if (!/^\s*\[\s*include(?:if)?\b/im.test(content)) return true;
  let inInclude = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const section = line.match(/^\[\s*([^\s\]]+)(?:\s+"([^"]*)")?\s*\]$/);
    if (section) {
      const kind = section[1].toLowerCase();
      if (kind === 'include') {
        inInclude = true;
      } else if (kind === 'includeif') {
        if (!SAFE_INCLUDEIF_COND.test(section[2] || '')) return false;
        inInclude = true;
      } else {
        inInclude = false;
      }
      continue;
    }
    if (!inInclude) continue;
    const kv = line.match(/^path\s*=\s*(.+)$/i);
    if (!kv) continue;
    const stripped = kv[1].replace(/\s+[#;].*$/, '').trim();
    const target = resolveIncludePath(stripped, resolved);
    if (!target) return false;
    if (!fingerprintGitConfig(target, parts, seen, depth + 1)) return false;
  }
  return true;
}
function persistentStamp(stamp) {
  const parts = [stamp];
  const seen = new Set();
  for (const file of globalGitConfigFiles()) {
    if (!fingerprintGitConfig(file, parts, seen, 0)) return null;
  }
  // gitConfigStamp ends with `<common git dir>:<mtime>:<size>` for the repository's config file.
  const last = stamp.split('|').pop() || '';
  const commonDir = last.replace(/:[^:]*:[^:]*$/, '');
  if (!commonDir || !fingerprintGitConfig(path.join(commonDir, 'config'), parts, seen, 0)) return null;
  // Config passed through the environment (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/KEY_n/VALUE_n)
  // joins the stamp as a hash, so the cache file never holds the values themselves.
  const envConfig = Object.keys(process.env)
    .filter((name) => name === 'GIT_CONFIG_PARAMETERS' || /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(name))
    .sort()
    .map((name) => `${name}=${process.env[name]}`)
    .join('\n');
  if (envConfig) parts.push(`env:${crypto.createHash('sha256').update(envConfig).digest('hex').slice(0, 16)}`);
  return parts.join('|');
}
function diskIdentityCacheGet(key, stamp) {
  if (!diskIdentityCacheEnabled()) return null;
  const entry = loadDiskIdentityCache()[key];
  if (!entry || typeof entry.stamp !== 'string' || !entry.value || typeof entry.value.projectKey !== 'string') return null;
  const full = persistentStamp(stamp);
  if (!full || entry.stamp !== full) return null;
  return { stamp, value: entry.value };
}
function diskIdentityCacheSet(key, entry) {
  if (!diskIdentityCacheEnabled()) return;
  const full = persistentStamp(entry.stamp);
  if (!full) return;
  try {
    const cache = loadDiskIdentityCache();
    cache[key] = { stamp: full, value: entry.value, at: Date.now() };
    const keys = Object.keys(cache);
    if (keys.length > DISK_IDENTITY_CACHE_MAX) {
      keys.sort((a, b) => (cache[a].at || 0) - (cache[b].at || 0));
      for (const old of keys.slice(0, keys.length - DISK_IDENTITY_CACHE_MAX)) delete cache[old];
    }
    const file = diskIdentityCachePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* cache is optional; never fail identity resolution over it */ }
}
// True when no .git exists in cwd or any parent of its real path, no parent is itself a bare repository
// (HEAD, objects/ and refs/, git's own test), and git's location is not set through the environment:
// then every git lookup below would fail, and each one costs a process spawn on every hook call.
function looksLikeBareRepo(dir) {
  try { return fs.statSync(path.join(dir, 'HEAD')).isFile() && fs.statSync(path.join(dir, 'objects')).isDirectory() && fs.statSync(path.join(dir, 'refs')).isDirectory(); } catch { return false; }
}
function outsideAnyRepo(cwd) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return false;
  let dir;
  try { dir = fs.realpathSync(path.resolve(String(cwd))); } catch { return false; } // a symlink is judged by its target
  for (let depth = 0; depth < 128; depth += 1) {
    if (looksLikeBareRepo(dir)) return false;
    try { fs.statSync(path.join(dir, '.git')); return false; } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return false; }
    const parent = path.dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
  return false;
}
// Pure-fs fast path for `git rev-parse --show-toplevel` on standard repos and linked worktrees.
// Returns null whenever git env overrides, bare repos, .git-internal paths, or core.worktree/includes
// could change git's own answer, so the caller falls back to spawning git.
function resolveGitToplevelFast(cwd) {
  const env = process.env;
  if (env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_CEILING_DIRECTORIES || env.GIT_DISCOVERY_ACROSS_FILESYSTEM) return null;
  let dir;
  try { dir = fs.realpathSync.native(path.resolve(String(cwd || process.cwd()))); } catch { return null; }
  if (dir.split(path.sep).includes('.git')) return null;
  for (let depth = 0; depth < 128; depth += 1) {
    if (looksLikeBareRepo(dir)) return null;
    const marker = path.join(dir, '.git');
    try {
      const stat = fs.statSync(marker);
      let gitDir = marker;
      if (stat.isFile()) {
        const match = fs.readFileSync(marker, 'utf8').match(/^gitdir:\s*(.+)$/m);
        if (!match) return null;
        gitDir = path.resolve(dir, match[1].trim());
      } else if (!stat.isDirectory()) {
        return null;
      }
      let commonDir = gitDir;
      try { commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch { /* standard checkout */ }
      const cfg = fs.readFileSync(path.join(commonDir, 'config'), 'utf8');
      if (/^\s*(?:worktree\s*=|bare\s*=\s*true|\[\s*include(?:if)?\b)/im.test(cfg)) return null;
      return dir;
    } catch (error) {
      if (error && error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}
function resolveLocalProjectUncached(cwd = process.cwd(), options = {}) {
  const noRepo = outsideAnyRepo(cwd);
  let root = (noRepo ? '' : git(cwd, ['rev-parse', '--show-toplevel'])) || path.resolve(cwd);
  try { root = fs.realpathSync(root); } catch { return { ...UNASSIGNED }; }
  const common = noRepo ? '' : git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const remotes = noRepo ? [] : git(root, ['remote']).split('\n').filter(Boolean).sort((a, b) => a.localeCompare(b));
  const remote = noRepo ? '' : git(root, ['remote', 'get-url', remotes.includes('origin') ? 'origin' : remotes[0] || 'origin']);
  if (canonicalRemote(remote)) return projectFromRemote(remote);
  // Common git metadata gives remote-less worktrees the identity of their repository.
  if (common && path.basename(common) === '.git') root = path.dirname(common);
  // A session started in the home folder belongs to no project; naming it after the user's login reads like a project called "<username>".
  const homeFolder = (() => { try { return fs.realpathSync(os.homedir()); } catch { return null; } })();
  const projectName = homeFolder && root === homeFolder ? 'Home folder (no project)' : safeProjectName(path.basename(root), 'Local project');
  return { projectKey: `local_${hash(`${machineIdentity(options)}\0${root}`)}`, projectName, identitySource: 'local' };
}
// A folder is a real project only when its git remote identifies it (the same rule as isRealProject in public/project-switcher.js).
function isProjectFolder(dir, options = {}) {
  if (!dir || typeof dir !== 'string') return false;
  // A deleted folder (in the Trash) is not a project, even when it still holds a git remote.
  if (require('./feedback-paths').isTrashedDir(dir)) return false;
  try { return resolveLocalProject(dir, options).identitySource === 'remote'; } catch { return false; }
}
function legacyAlias(record = {}, options = {}) {
  const registry = options.recordType === 'agent-registry.jsonl' || record.recordType === 'agent-registry.jsonl';
  const value = record.scope?.projectId || record.metadata?.project || record.metadata?.repo || record.projectId || (registry ? record.registryProject || record.project : null);
  if (typeof value !== 'string' || !value.trim() || /^(unknown|global|default|none|null|unassigned|n\/a)$/i.test(value.trim())) return null;
  return value;
}
function recordedRemotes(record = {}) {
  return [record.remoteUrl, record.remote, record.metadata?.remoteUrl, record.metadata?.remote, record.scope?.remoteUrl, record.scope?.remote].filter((value) => canonicalRemote(value));
}
function legacyDescriptor(alias) { return { projectKey: `legacy_${hash(alias)}`, projectName: safeProjectName(alias, 'Legacy project') + ' (legacy)', identitySource: 'legacy' }; }
function resolveProjectEvidence(record = {}, options = {}) {
  const outcome = (descriptor, evidence, reason = null, anchorEvidence = null) => ({ descriptor, evidence, reason, anchorEvidence });
  const missing = (reason) => outcome({ ...UNASSIGNED }, 'unassigned', reason);
  if (validProjectKey(record.projectKey) && record.projectKey !== 'unassigned') return outcome({ projectKey: record.projectKey, projectName: safeProjectName(record.projectName, 'Project'), identitySource: record.identitySource || 'recorded' }, 'recorded_key');
  const remotes = recordedRemotes(record);
  if (new Set(remotes.map(canonicalRemote)).size > 1) return missing('conflicting_recorded_remotes');
  if (remotes.length) return outcome(projectFromRemote(remotes[0], record.projectName), 'recorded_remote');
  const recordType = options.recordType || record.recordType;
  const alias = legacyAlias(record, options);
  const references = [];
  if (record.sourceFeedbackId) references.push([options.feedbackById?.get(record.sourceFeedbackId), 'feedback_reference']);
  if (record.sourceLessonId) references.push([options.lessonById?.get(record.sourceLessonId), 'lesson_reference']);
  const agentId = record.agentId || (recordType === 'observed-agents.jsonl' ? record.id : null);
  if (agentId) references.push([options.registryById?.get(agentId), 'agent_registry_reference']);
  const usable = references.filter(([candidate]) => candidate && candidate.projectKey !== 'unassigned');
  if (references.some(([candidate]) => candidate?.ambiguous)) return missing('ambiguous_source_id');
  const canonical = usable.map(([candidate]) => candidate).filter((candidate) => candidate && /^(repo|local)_/.test(candidate.projectKey));
  if (new Set(canonical.map((candidate) => candidate.projectKey)).size > 1) return missing('conflicting_references');
  // A directory's git remote today is not evidence of what it was when the row was written, so paths never attribute.
  if (new Set(usable.map(([candidate]) => candidate.projectKey)).size > 1) return missing('conflicting_references');
  if (usable.length) { const [candidate, evidence] = usable[0]; return outcome({ projectKey: candidate.projectKey, projectName: candidate.projectName, identitySource: evidence }, evidence, null, candidate.evidence || candidate.identitySource); }
  const session = options.sessionLookup?.(record);
  if (alias && session?.projectKey === legacyDescriptor(alias).projectKey) return outcome(legacyDescriptor(alias), recordType === 'agent-registry.jsonl' ? 'registry_legacy_project' : 'legacy_scope');
  if (session?.ambiguous) return missing('conflicting_session');
  if (session?.projectKey && session.projectKey !== 'unassigned') return outcome({ projectKey: session.projectKey, projectName: session.projectName, identitySource: 'session_anchor' }, 'session_anchor', null, session.evidence);
  if (alias) return outcome(legacyDescriptor(alias), recordType === 'agent-registry.jsonl' ? 'registry_legacy_project' : 'legacy_scope');
  return missing('no_admissible_evidence');
}
function projectForRecord(record = {}, options = {}) { return resolveProjectEvidence(record, options).descriptor; }
// A label shared with another row is a guess, so no label-to-repo map is built.
function buildAliases() { return new Map(); }
function matchesProject(record, projectKey, options = {}) { return projectKey == null || projectForRecord(record, options).projectKey === projectKey; }
function isGeneratedGate(gate = {}) { return Boolean(gate.autoPromoted || gate.generated || gate.sourceLessonId || gate.sourceFeedbackId || gate.source === 'auto-promote' || /^auto[-_]/.test(gate.id || '')); }
function resolveRepoRootPath(cwd = process.cwd()) {
  const target = path.resolve(String(cwd || process.cwd()));
  const noRepo = outsideAnyRepo(target);
  let root = (noRepo ? '' : git(target, ['rev-parse', '--show-toplevel'])) || target;
  if (!noRepo) {
    const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (common && path.basename(common) === '.git') root = path.dirname(common);
  }
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
}
function computeRepoRootHash(cwd = process.cwd()) {
  return hash(resolveRepoRootPath(cwd));
}
function resolveRepoIsolation(cwd = process.cwd(), options = {}) {
  const project = resolveLocalProject(cwd, options);
  const repoRoot = resolveRepoRootPath(cwd);
  return { ...project, repoRoot, repoRootHash: hash(repoRoot) };
}
function gateAppliesToProject(gate, projectKey, options = {}) {
  if (!gate || gate.active === false || gate.enabled === false) return false;
  if (gate.scope === 'global') return true;
  if (validRepoRootHash(gate.repoRootHash)) {
    if (validRepoRootHash(options.repoRootHash) && gate.repoRootHash !== options.repoRootHash) return false;
    if (options.strictRepoIsolation === true && !validRepoRootHash(options.repoRootHash)) return false;
  }
  // Enforcement must not vanish on upgrade: a gate with no recorded project keeps applying everywhere.
  if (gate.legacyUnscoped) return true;
  if (gate.scope === 'project' || validProjectKey(gate.projectKey)) return validProjectKey(gate.projectKey) && gate.projectKey !== 'unassigned' && gate.projectKey === (projectKey || 'unassigned');
  return true;
}
function parseProjectSelection(searchParams, headers = {}, body = {}) {
  const values = searchParams?.getAll('project') || [];
  if (values.length > 1) throw invalid('Repeated project selection');
  const supplied = [...values, headers['x-thumbgate-project'], body.projectKey].filter((value) => value !== undefined && value !== null);
  const normalized = supplied.map((value) => {
    if (value === 'all') return null;
    if (!validProjectKey(value)) throw invalid('Invalid project key');
    return value;
  });
  if (normalized.some((value) => value !== normalized[0])) throw invalid('Conflicting project selections');
  return normalized.length ? normalized[0] : null;
}
// A project the caller names (hosted connectors have no folder to read it from).
function projectFromName(value) {
  const projectName = safeProjectName(value, '');
  if (!projectName) return null;
  return { projectKey: `local_${hash(`named-project:${projectName.toLowerCase()}`)}`, projectName, identitySource: 'named' };
}

function projectForCapture(input = {}, options = {}) {
  if (input.projectKey != null && !validProjectKey(input.projectKey)) throw invalid('Invalid project key');
  const remote = input.remoteUrl ? projectFromRemote(input.remoteUrl, input.projectName) : null;
  if (remote && input.projectKey && remote.projectKey !== input.projectKey) throw invalid('Project key does not match remote');
  if (options.hosted) return remote || (input.projectKey ? projectForRecord(input) : { ...UNASSIGNED });
  // With no explicit cwd, key the capture to the project whose store it is written to (THUMBGATE_PROJECT_DIR,
  // CLAUDE_PROJECT_DIR, the active project), not the process cwd: an MCP server started in "/" or a parent folder
  // stamped captures with a key the status line never counts (1 Dec 2026).
  const dir = input.cwd || options.cwd || (() => {
    try { return require('./feedback-paths').resolveProjectDir({ env: options.env || process.env }); } catch { return process.cwd(); }
  })();
  const descriptor = resolveLocalProject(dir, options);
  if ((input.projectKey && input.projectKey !== descriptor.projectKey) || (remote && remote.projectKey !== descriptor.projectKey)) throw invalid('Project key does not match execution directory');
  // Always record where this key lives (the identity cache is capped and skipped under git includeIf), so a folder
  // the owner excludes can be found in shared stores (scripts/feedback-store-registry.js).
  try { require('./feedback-store-registry').recordProjectOrigin(descriptor.projectKey, dir, options.env || process.env); } catch { /* optional */ }
  return descriptor;
}
// What `thumbgate dashboard --open` puts in the URL. A folder with no git remote (a scratch or Trash folder, the home folder)
// is not a project, so the dashboard opens on all projects instead of silently showing that folder's few records.
function dashboardProjectParam(projectDir, options = {}) {
  if (require('./feedback-paths').isTrashedDir(projectDir)) return 'all';
  const d = resolveLocalProject(projectDir, options);
  return d.identitySource === 'remote' && d.projectKey ? d.projectKey : 'all';
}
module.exports = { projectFromName, readPlatformUuidCache, writePlatformUuidCache, outsideAnyRepo, resolveGitToplevelFast, fingerprintGitConfig, clearLocalProjectCache, dashboardProjectParam, KEY_RE, REPO_ROOT_HASH_RE, UNASSIGNED, hash, validProjectKey, validRepoRootHash, safeProjectName, canonicalRemote, projectFromRemote, resolveLocalProject, resolveRepoRootPath, computeRepoRootHash, resolveRepoIsolation, isProjectFolder, legacyAlias, recordedRemotes, resolveProjectEvidence, projectForRecord, buildAliases, matchesProject, gateAppliesToProject, isGeneratedGate, parseProjectSelection, projectForCapture };
