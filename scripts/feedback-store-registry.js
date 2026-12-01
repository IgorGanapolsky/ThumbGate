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
// never listed, read or counted, and is never registered. So is ~/.thumbgate/projects/<key> for a project whose
// folder is inside one (the key is looked up in the project-identity cache).
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

function homeOf(env) { return env.HOME || env.USERPROFILE || os.homedir(); }

function canonical(p) {
  let abs = path.resolve(String(p || ''));
  try { abs = fs.realpathSync(abs); } catch { /* a missing folder is compared as written */ }
  return CASE_INSENSITIVE_FS ? abs.toLowerCase() : abs;
}

function excludedRoots(env = process.env) {
  const home = homeOf(env);
  const roots = String(env.THUMBGATE_EXCLUDED_STORES || '').split(',');
  try { roots.push(...fs.readFileSync(path.join(home, '.thumbgate', 'excluded-stores.txt'), 'utf8').split('\n')); } catch { /* none */ }
  return roots.map((r) => r.trim()).filter((r) => r && !r.startsWith('#'))
    .map((r) => canonical(r === '~' ? home : r.startsWith('~/') ? path.join(home, r.slice(2)) : r));
}

function underRoot(abs, roots) {
  return roots.some((root) => abs === root || abs.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
}

/** Project keys whose folder (as recorded by the project-identity cache) is inside an excluded root. */
function excludedProjectKeys(env = process.env, roots = excludedRoots(env)) {
  const keys = new Set();
  if (!roots.length) return keys;
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(homeOf(env), '.thumbgate', 'cache', 'project-identity.json'), 'utf8'));
    for (const [entryKey, entry] of Object.entries(cache || {})) {
      const cwd = String(entryKey).split('\0')[0];
      const projectKey = entry && entry.value && entry.value.projectKey;
      if (projectKey && cwd && underRoot(canonical(cwd), roots)) keys.add(projectKey);
    }
  } catch { /* no cache yet */ }
  return keys;
}

// Claude Code keeps each session under ~/.claude/projects/<cwd with every non-alphanumeric character as "-">.
// A transcript folder for a session started inside an excluded root is skipped (a sibling whose name only
// extends the prefix is skipped too: excluding too much is the safe side).
function isExcludedTranscriptDir(dirName, env = process.env) {
  const roots = excludedRoots(env);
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
  // ~/.thumbgate/projects/<key>[/...] holds one project's rows away from its folder.
  const projectsDir = canonical(path.join(homeOf(env), '.thumbgate', 'projects'));
  if (abs.startsWith(projectsDir + path.sep)) {
    const key = abs.slice(projectsDir.length + 1).split(path.sep)[0];
    const keys = excludedProjectKeys(env, roots);
    if ([...keys].some((k) => (CASE_INSENSITIVE_FS ? k.toLowerCase() : k) === key)) return true;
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

module.exports = { registerStore, listStores, registryPath, isExcludedStore, excludedProjectKeys, isExcludedTranscriptDir };
