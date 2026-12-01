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
// never listed, read or counted, and is never registered.
function excludedRoots(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const roots = String(env.THUMBGATE_EXCLUDED_STORES || '').split(',');
  try { roots.push(...fs.readFileSync(path.join(home, '.thumbgate', 'excluded-stores.txt'), 'utf8').split('\n')); } catch { /* none */ }
  return roots.map((r) => r.trim()).filter((r) => r && !r.startsWith('#'))
    .map((r) => path.resolve(r.startsWith('~/') ? path.join(home, r.slice(2)) : r));
}

function isExcludedStore(dir, env = process.env) {
  const abs = path.resolve(String(dir || ''));
  return excludedRoots(env).some((root) => abs === root || abs.startsWith(root + path.sep));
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
    const next = [{ dir: abs, at: now }, ...stores.filter((s) => s.dir !== abs)].slice(0, MAX_STORES);
    const file = registryPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ stores: next }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* the registry is a convenience; capture and rendering never fail over it */ }
}

module.exports = { registerStore, listStores, registryPath, isExcludedStore };
