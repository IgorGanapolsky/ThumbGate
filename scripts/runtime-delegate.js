'use strict';

// Every install path converges on one self-updating copy: ~/.thumbgate/runtime.
//
// A global `npm i -g thumbgate`, an npx cache entry, a marketplace plugin copy and hooks pinned to
// `npm exec thumbgate@<old>` all keep running the version they were installed with. The hook runtime
// is the copy that updates itself in the background (runtime-auto-update.js), so when it is newer
// than the copy that was started, that copy hands the whole command to it (Volta-style). The person
// never runs an update command and never sees two versions disagree.
//
// Off: THUMBGATE_NO_DELEGATE=1. Never in CI, never from a git checkout, never from the runtime itself.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PKG_ROOT = path.join(__dirname, '..');

function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function isOlder(a, b) {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i];
  }
  return false;
}

function readVersion(pkgRoot) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version;
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}

/**
 * The runtime CLI to hand off to, or null to run here. Cheap: two small file reads.
 * @returns {{ cli: string, from: string, to: string } | null}
 */
function delegationTarget({ env = process.env, pkgRoot = PKG_ROOT } = {}) {
  try {
    if (env.THUMBGATE_NO_DELEGATE === '1' || env.THUMBGATE_DELEGATED === '1') return null;
    if (env.CI === 'true' || env.CI === '1') return null;
    if (fs.existsSync(path.join(pkgRoot, '.git'))) return null;
    const home = env.HOME || env.USERPROFILE || os.homedir();
    const runtimePkg = path.join(home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate');
    const here = path.resolve(pkgRoot);
    if (here === path.resolve(runtimePkg) || here.startsWith(path.resolve(home, '.thumbgate', 'runtime') + path.sep)) return null;
    const from = readVersion(pkgRoot);
    const to = readVersion(runtimePkg);
    if (!from || !to || !isOlder(from, to)) return null;
    const cli = path.join(runtimePkg, 'bin', 'cli.js');
    if (!fs.existsSync(cli)) return null;
    return { cli, from, to };
  } catch {
    return null;
  }
}

/**
 * Run the command in the newer runtime and return its exit code, or null to run it here.
 * stdin/stdout/stderr pass straight through, so hooks behave exactly as if the runtime ran them.
 */
// `input`: stdin text this process already read (the gate-check fast path reads the payload first); the runtime gets
// the same text on its stdin.
function delegateIfNewer({ argv = process.argv.slice(2), env = process.env, pkgRoot = PKG_ROOT, nodePath = process.execPath, run = spawnSync, input } = {}) {
  const target = delegationTarget({ env, pkgRoot });
  if (!target) return null;
  try {
    // `update` on a Homebrew or Scoop copy must answer for that copy. The runtime would only report on itself.
    if (argv[0] === 'update' && ['homebrew', 'scoop'].includes(require('./update-command').detectInstallMethod({ pkgRoot, env }))) return null;
    const res = run(nodePath, [target.cli, ...argv], {
      ...(typeof input === 'string' ? { input, stdio: ['pipe', 'inherit', 'inherit'] } : { stdio: 'inherit' }),
      env: { ...env, THUMBGATE_DELEGATED: '1', THUMBGATE_DELEGATED_FROM: target.from },
      windowsHide: true,
    });
    if (!res || res.error) return null; // could not start the runtime: run this copy instead
    if (typeof res.status === 'number') return res.status;
    return res.signal ? 1 : 0;
  } catch {
    return null;
  }
}

module.exports = { delegationTarget, delegateIfNewer, isOlder };
