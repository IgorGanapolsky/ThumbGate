'use strict';

/**
 * feedback-store-registry.js: the list of every ThumbGate feedback store on this machine.
 *
 * A thumb is stored in the project it was given in (or in ~/.thumbgate). The status line counted only the current
 * project, so a 👎 given in another project never showed and the counter looked stuck (Igor, 1 Dec 2026). Every
 * capture and every status-line render registers its store here, so an all-projects total can read them all.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_STORES = 200;

function registryPath(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, '.thumbgate', 'cache', 'feedback-stores.json');
}

// Folders the owner never wants read: work for an employer, a client's repo (Igor, 1 Dec 2026). Listed one per
// line in ~/.thumbgate/excluded-stores.txt or comma-separated in THUMBGATE_EXCLUDED_STORES. A store inside one is
// never listed, read or counted, and is never registered. So is ~/.thumbgate/projects/<name> for a project whose
// folder is inside one, or unknown while an exclusion is set (origins: the project-identity cache plus
// project-origins.json, which every capture writes).
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

function homeOf(env) { return env.HOME || env.USERPROFILE || os.homedir(); }

function canonical(p) {
  let abs = path.resolve(String(p || ''));
  try { abs = fs.realpathSync(abs); } catch { /* a missing folder is compared as written */ }
  return CASE_INSENSITIVE_FS ? abs.toLowerCase() : abs;
}

// Roots as written (with ~ expanded), before realpath.
function excludedRootsAsWritten(env = process.env) {
  const home = homeOf(env);
  const roots = String(env.THUMBGATE_EXCLUDED_STORES || '').split(',');
  try { roots.push(...fs.readFileSync(path.join(home, '.thumbgate', 'excluded-stores.txt'), 'utf8').split('\n')); } catch { /* none */ }
  return roots.map((r) => r.trim()).filter((r) => r && !r.startsWith('#'))
    .map((r) => path.resolve(r === '~' ? home : r.startsWith('~/') ? path.join(home, r.slice(2)) : r));
}

function excludedRoots(env = process.env) {
  return excludedRootsAsWritten(env).map(canonical);
}

function underRoot(abs, roots) {
  return roots.some((root) => abs === root || abs.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
}

function originsPath(env = process.env) {
  return path.join(homeOf(env), '.thumbgate', 'cache', 'project-origins.json');
}

/**
 * Every known project: { projectKey -> cwd }. Two sources: the project-identity cache (capped and sometimes not
 * written, e.g. when git config uses includeIf) and project-origins.json, which every feedback capture writes.
 */
function knownOrigins(env = process.env) {
  const origins = [];
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(homeOf(env), '.thumbgate', 'cache', 'project-identity.json'), 'utf8'));
    for (const [entryKey, entry] of Object.entries(cache || {})) {
      const cwd = String(entryKey).split('\0')[0];
      const projectKey = entry && entry.value && entry.value.projectKey;
      if (projectKey && cwd) origins.push({ projectKey, cwd });
    }
  } catch { /* no cache yet */ }
  try {
    const recorded = JSON.parse(fs.readFileSync(originsPath(env), 'utf8'));
    for (const [projectKey, value] of Object.entries(recorded || {})) {
      for (const cwd of Array.isArray(value) ? value : [value]) if (projectKey && typeof cwd === 'string') origins.push({ projectKey, cwd });
    }
  } catch { /* none recorded yet */ }
  return origins;
}

/**
 * Record where a project lives, so an exclusion can find its rows and its ~/.thumbgate/projects/<name> store. A key
 * keeps every folder it was seen in (up to 16, and a folder under an excluded root is never dropped): a second clone
 * outside an excluded folder must not hide the first.
 */
function recordProjectOrigin(projectKey, cwd, env = process.env) {
  if (!projectKey || !cwd) return;
  try {
    const file = originsPath(env);
    let data = {};
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* first write */ }
    const abs = path.resolve(cwd);
    const prior = Array.isArray(data[projectKey]) ? data[projectKey] : (typeof data[projectKey] === 'string' ? [data[projectKey]] : []);
    if (prior.includes(abs)) return;
    const roots = excludedRoots(env);
    const all = [abs, ...prior];
    const pinned = all.filter((dir) => underRoot(canonical(dir), roots));
    data[projectKey] = [...pinned, ...all.filter((dir) => !pinned.includes(dir)).slice(0, Math.max(0, 16 - pinned.length))];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* never fails a capture */ }
}

/** Project keys whose folder is inside an excluded root. */
function excludedProjectKeys(env = process.env, roots = excludedRoots(env)) {
  const keys = new Set();
  if (!roots.length) return keys;
  for (const { projectKey, cwd } of knownOrigins(env)) if (underRoot(canonical(cwd), roots)) keys.add(projectKey);
  return keys;
}

/**
 * Should a row with this projectKey be skipped? Yes when its project is under an excluded root, and also when an
 * exclusion is set and the project's folder is unknown: unknown fails closed (round 2 review, B3).
 */
function isExcludedProjectKey(projectKey, env = process.env, roots = excludedRoots(env), origins = knownOrigins(env)) {
  if (!roots.length || !projectKey || projectKey === 'unassigned') return false;
  const mine = origins.filter((o) => o.projectKey === projectKey);
  return mine.length === 0 || mine.some((o) => underRoot(canonical(o.cwd), roots));
}

/** A fast `(projectKey) => boolean` for filtering many rows: one read of the roots and origins. */
function projectKeyFilter(env = process.env) {
  const roots = excludedRoots(env);
  if (!roots.length) return () => false;
  const origins = knownOrigins(env);
  return (projectKey) => isExcludedProjectKey(projectKey, env, roots, origins);
}

// Claude Code keeps each session under ~/.claude/projects/<cwd with every non-alphanumeric character as "-">.
// A transcript folder for a session started inside an excluded root is skipped (a sibling whose name only
// extends the prefix is skipped too: excluding too much is the safe side).
function isExcludedTranscriptDir(dirName, env = process.env) {
  // A session's folder name comes from its logical cwd, which may run through a symlink: check both forms.
  const roots = [...new Set([...excludedRoots(env), ...excludedRootsAsWritten(env).map((r) => (CASE_INSENSITIVE_FS ? r.toLowerCase() : r))])];
  if (!roots.length) return false;
  const name = String(path.basename(String(dirName || '')));
  const norm = CASE_INSENSITIVE_FS ? name.toLowerCase() : name;
  return roots.some((root) => {
    const encoded = root.replace(/[^a-zA-Z0-9]/g, '-');
    return norm === encoded || norm.startsWith(`${encoded}-`);
  });
}

function isExcludedStore(dir, env = process.env) {
  const roots = excludedRoots(env);
  if (!roots.length || !dir) return false;
  const abs = canonical(dir);
  if (underRoot(abs, roots)) return true;
  // ~/.thumbgate/projects/<name>[/...] holds one project's rows away from its folder. <name> is the folder's base
  // name (feedback-paths getGlobalFeedbackDir) or, in older stores, its project key. Unknown origin fails closed.
  const projectsDir = canonical(path.join(homeOf(env), '.thumbgate', 'projects'));
  if (abs.startsWith(projectsDir + path.sep)) {
    const name = abs.slice(projectsDir.length + 1).split(path.sep)[0];
    const fold = (v) => (CASE_INSENSITIVE_FS ? String(v).toLowerCase() : String(v));
    const mine = knownOrigins(env).filter((o) => fold(o.projectKey) === name || fold(path.basename(o.cwd)) === name);
    return mine.length === 0 || mine.some((o) => underRoot(canonical(o.cwd), roots));
  }
  return false;
}

function listStores(env = process.env) {
  try {
    const data = JSON.parse(fs.readFileSync(registryPath(env), 'utf8'));
    return Array.isArray(data.stores) ? data.stores.filter((s) => s && typeof s.dir === 'string' && !isExcludedStore(s.dir, env)) : [];
  } catch { return []; }
}

/** Remember a feedback dir. Cheap when it is already listed; never throws. */
function registerStore(dir, env = process.env) {
  if (!dir || isExcludedStore(dir, env)) return;
  try {
    const abs = path.resolve(dir);
    const stores = listStores(env);
    const now = Date.now();
    const found = stores.find((s) => s.dir === abs);
    if (found && now - (found.at || 0) < 6 * 60 * 60 * 1000) return;
    // listStores already drops excluded stores, so this write also prunes ones registered before the exclusion.
    const next = [{ dir: abs, at: now }, ...stores.filter((s) => s.dir !== abs)].slice(0, MAX_STORES);
    const file = registryPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ stores: next }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* the registry is a convenience; capture and rendering never fail over it */ }
}

module.exports = {
  registerStore, listStores, registryPath, excludedRoots, isExcludedStore, excludedProjectKeys, isExcludedProjectKey, projectKeyFilter, isExcludedTranscriptDir,
  recordProjectOrigin, knownOrigins,
};
