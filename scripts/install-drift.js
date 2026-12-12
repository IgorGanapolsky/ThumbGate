'use strict';

// Every copy of ThumbGate on a machine, side by side (field audit, 8 Dec 2026: five versions at once on one Mac and
// `doctor` called the hook runtime "current" because it only compared it with the copy that ran the check).
//
// scanInstalls() reads the copies without running any of them: the hook runtime, the global npm install, the
// ~/.thumbgate/checkout clone, the Cursor extension folders and the LaunchAgents that point at ThumbGate paths.
// applyDriftFixes() is what `thumbgate self-update --all` runs afterwards. Neither throws.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FIX_COMMAND = 'npx thumbgate@latest self-update --all';

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compare(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function readPackageVersion(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return pkg && pkg.name === 'thumbgate' && typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

// The package folder that holds a resolved `thumbgate` binary (bin/cli.js, or a symlink into it).
function packageDirOf(file) {
  let dir = path.dirname(file);
  for (let i = 0; i < 6; i += 1) {
    if (readPackageVersion(dir)) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

function findGlobalInstall(home, env) {
  const runtimeRoot = path.join(home, '.thumbgate');
  for (const entry of String(env.PATH || '').split(path.delimiter)) {
    if (!entry) continue;
    const candidate = path.join(entry, 'thumbgate');
    let real;
    try { real = fs.realpathSync(candidate); } catch { continue; }
    if (real.startsWith(runtimeRoot + path.sep)) continue; // the hook shim, not the global package
    const dir = packageDirOf(real);
    if (dir) return { dir, version: readPackageVersion(dir) };
  }
  return null;
}

function cursorExtensionDirs(home) {
  const root = path.join(home, '.cursor', 'extensions');
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  return names
    .map((name) => {
      const m = /^igorganapolsky\.thumbgate-(\d+\.\d+\.\d+)/i.exec(name);
      return m ? { name, dir: path.join(root, name), version: m[1] } : null;
    })
    .filter(Boolean)
    .sort((a, b) => compare(b.version, a.version));
}

// plist <string> values are XML-escaped (scripts/reddit-monitor-launchd.js writes R&amp;D for R&D).
function decodeXml(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// A LaunchAgent named com.thumbgate.* whose command or working folder is under the home folder and no longer exists.
function deadLaunchAgents(home) {
  const root = path.join(home, 'Library', 'LaunchAgents');
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  const dead = [];
  for (const name of names) {
    if (!/^com\.thumbgate\..+\.plist$/.test(name)) continue;
    const file = path.join(root, name);
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    // Only what launchd actually runs or starts in: ProgramArguments and WorkingDirectory. Other strings
    // (log paths, env values) may legitimately not exist yet and must not mark the agent dead.
    const args = (text.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/) || [])[1] || '';
    const cwd = (text.match(/<key>WorkingDirectory<\/key>\s*<string>([^<]+)<\/string>/) || [])[1];
    const candidates = [...args.matchAll(/<string>([^<]+)<\/string>/g)].map((m) => decodeXml(m[1]));
    if (cwd) candidates.push(decodeXml(cwd));
    const paths = candidates.filter((p) => p.startsWith(home + path.sep));
    const missingPaths = paths.filter((p) => !fs.existsSync(p));
    if (missingPaths.length) dead.push({ label: name.replace(/\.plist$/, ''), file, missing: missingPaths[0], missingPaths });
  }
  return dead;
}

function scanInstalls(options = {}) {
  const env = options.env || process.env;
  const home = options.home || env.HOME || env.USERPROFILE || os.homedir();
  const copies = [];
  const runtime = readPackageVersion(path.join(home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate'));
  if (runtime) copies.push({ kind: 'runtime', label: 'hook runtime (~/.thumbgate/runtime)', version: runtime });
  const global = options.skipGlobal ? null : findGlobalInstall(home, env);
  if (global && global.version) copies.push({ kind: 'global', label: `global npm install (${global.dir})`, version: global.version });
  const checkoutDir = path.join(home, '.thumbgate', 'checkout', 'ThumbGate');
  const checkout = readPackageVersion(checkoutDir);
  if (checkout) copies.push({ kind: 'checkout', label: 'checkout (~/.thumbgate/checkout/ThumbGate)', version: checkout, dir: checkoutDir });
  const extensions = cursorExtensionDirs(home);
  if (extensions.length) copies.push({ kind: 'cursor-extension', label: `Cursor extension (${extensions[0].name})`, version: extensions[0].version });
  const staleExtensions = extensions.slice(1);

  const known = [...copies.map((c) => c.version), options.packageVersion].filter(Boolean);
  const newest = known.reduce((a, b) => (compare(b, a) > 0 ? b : a), known[0] || null);
  const behind = copies.filter((c) => newest && compare(c.version, newest) < 0);
  const dead = deadLaunchAgents(home);
  return {
    newest,
    copies,
    behind,
    staleExtensions,
    deadLaunchAgents: dead,
    drifted: behind.length > 0 || staleExtensions.length > 0 || dead.length > 0,
    fixCommand: FIX_COMMAND,
  };
}

function describeDrift(scan) {
  const lines = [];
  for (const c of scan.behind) lines.push(`${c.label} is ${c.version}; newest here is ${scan.newest}.`);
  if (scan.staleExtensions.length) lines.push(`${scan.staleExtensions.length} older Cursor extension folder(s) are still installed (${scan.staleExtensions.map((e) => e.version).join(', ')}).`);
  for (const a of scan.deadLaunchAgents) lines.push(`LaunchAgent ${a.label} points at ${a.missing}, which no longer exists.`);
  return lines;
}

/**
 * What `self-update --all` does after the runtime and global refresh: fast-forward a clean checkout, remove older
 * Cursor extension folders (the newest stays), and disable LaunchAgents whose target is gone (the plist is renamed,
 * not deleted). `run(cmd, args)` and `fsApi` are injectable for tests.
 */
function applyDriftFixes(scan, options = {}) {
  const run = options.run || ((cmd, args) => require('node:child_process').execFileSync(cmd, args, { stdio: 'pipe', encoding: 'utf8', timeout: 60000 }));
  const fsApi = options.fs || fs;
  const done = [];
  const failed = [];
  const checkout = scan.copies.find((c) => c.kind === 'checkout');
  if (checkout && scan.behind.includes(checkout)) {
    try {
      const status = String(run('git', ['-C', checkout.dir, 'status', '--porcelain'])).trim();
      if (status) failed.push(`checkout has local changes, left alone (${checkout.dir})`);
      else {
        run('git', ['-C', checkout.dir, 'pull', '--ff-only', '--quiet']);
        done.push(`fast-forwarded the checkout (${checkout.dir})`);
      }
    } catch (err) { failed.push(`checkout update failed: ${err.message}`); }
  }
  for (const ext of scan.staleExtensions) {
    try { fsApi.rmSync(ext.dir, { recursive: true, force: true }); done.push(`removed Cursor extension ${ext.name}`); } catch (err) { failed.push(`could not remove ${ext.name}: ${err.message}`); }
  }
  for (const agent of scan.deadLaunchAgents) {
    // The checkout fast-forward above may have restored a target; only disable an agent whose paths are still gone.
    const stillMissing = (agent.missingPaths || [agent.missing]).filter((p) => !fsApi.existsSync(p));
    if (!stillMissing.length) continue;
    try {
      try { run('launchctl', ['bootout', `gui/${process.getuid ? process.getuid() : 501}/${agent.label}`]); } catch { /* not loaded */ }
      fsApi.renameSync(agent.file, `${agent.file}.disabled`);
      done.push(`disabled LaunchAgent ${agent.label} (renamed to .plist.disabled)`);
    } catch (err) { failed.push(`could not disable ${agent.label}: ${err.message}`); }
  }
  return { done, failed };
}

module.exports = { scanInstalls, applyDriftFixes, describeDrift, FIX_COMMAND, compare };
