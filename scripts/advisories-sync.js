'use strict';

/**
 * advisories-sync.js: `thumbgate advisories sync [--lockfile package-lock.json] [--out .thumbgate/advisories.json]`
 *
 * Reads the exact package versions in an npm lockfile, asks OSV (https://api.osv.dev) which of them have known
 * advisories, and writes the local list that scripts/known-bad-install-check.js reads. This is the only step that
 * uses the network, and it sends package names and versions only, never source, paths or secrets. Run it from your
 * scheduler or CI; the gate itself never calls out.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const OSV_BATCH_URL = 'https://api.osv.dev/v1/querybatch';
const BATCH_SIZE = 500;

/** [{ name, version }] from a lockfile v2/v3 (`packages`) or v1 (`dependencies`). */
function lockfilePackages(lock) {
  const out = new Map();
  for (const [key, meta] of Object.entries((lock && lock.packages) || {})) {
    const at = key.lastIndexOf('node_modules/');
    if (at === -1 || !meta || !meta.version) continue;
    out.set(`${key.slice(at + 'node_modules/'.length)}@${meta.version}`, { name: key.slice(at + 'node_modules/'.length), version: meta.version });
  }
  const walk = (deps) => {
    for (const [name, meta] of Object.entries(deps || {})) {
      if (meta && meta.version) out.set(`${name}@${meta.version}`, { name, version: meta.version });
      if (meta && meta.dependencies) walk(meta.dependencies);
    }
  };
  walk(lock && lock.dependencies);
  return [...out.values()];
}

function postJson(url, body, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) { reject(new Error(`OSV answered HTTP ${res.statusCode}`)); return; }
        try { resolve(JSON.parse(data)); } catch { reject(new Error('OSV answer was not JSON')); }
      });
    });
    req.on('error', () => reject(new Error('OSV unreachable')));
    req.on('timeout', () => { req.destroy(); reject(new Error('OSV timeout')); });
    req.write(payload);
    req.end();
  });
}

/** Groups affected versions per package into the advisory file shape. */
async function buildAdvisories(packages, { query = (body) => postJson(OSV_BATCH_URL, body) } = {}) {
  const byName = new Map();
  for (let i = 0; i < packages.length; i += BATCH_SIZE) {
    const slice = packages.slice(i, i + BATCH_SIZE);
    const answer = await query({ queries: slice.map((p) => ({ package: { name: p.name, ecosystem: 'npm' }, version: p.version })) });
    (answer.results || []).forEach((result, idx) => {
      const vulns = (result && result.vulns) || [];
      if (!vulns.length) return;
      const pkg = slice[idx];
      const entry = byName.get(pkg.name) || { ecosystem: 'npm', name: pkg.name, versions: [], ids: [] };
      entry.versions.push(pkg.version);
      for (const v of vulns) if (v.id && !entry.ids.includes(v.id)) entry.ids.push(v.id);
      byName.set(pkg.name, entry);
    });
  }
  return [...byName.values()].map((e) => ({ ecosystem: e.ecosystem, name: e.name, versions: e.versions, id: e.ids.slice(0, 3).join(', ') }));
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const opt = (name, fallback) => { const at = argv.indexOf(name); return at !== -1 && argv[at + 1] ? argv[at + 1] : fallback; };
  const lockfile = path.resolve(opt('--lockfile', 'package-lock.json'));
  const out = path.resolve(opt('--out', path.join('.thumbgate', 'advisories.json')));
  let lock;
  try { lock = JSON.parse(fs.readFileSync(lockfile, 'utf8')); } catch { console.error(`Cannot read ${lockfile}. Pass --lockfile <package-lock.json>.`); return 1; }
  const packages = lockfilePackages(lock);
  let advisories;
  try { advisories = await buildAdvisories(packages, deps); } catch (err) { console.error(`Advisory sync failed: ${err.message}. The existing list was left as it is.`); return 1; }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify({ source: 'osv.dev', syncedAt: new Date().toISOString(), packages: advisories }, null, 2)}\n`);
  console.log(`Checked ${packages.length} locked packages: ${advisories.length} with known advisories. Wrote ${out}.`);
  console.log('Turn the install check on with THUMBGATE_ADVISORY_INSTALLS=1 (warn-only). This is not a vulnerability scanner; keep yours in CI.');
  return 0;
}

module.exports = { lockfilePackages, buildAdvisories, main };

if (require.main === module) main().then((code) => { process.exitCode = code; });
