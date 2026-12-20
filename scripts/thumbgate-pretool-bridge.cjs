#!/usr/bin/env node
'use strict';

// Kiro PreToolUse bridge (~/.kiro/hooks/thumbgate.json runs this on every tool, matcher ".*").
//
// Field report, 20 Dec 2026 (findings 8-9): after ThumbGate was uninstalled, this hook kept running and Kiro was
// refused on every call, because a missing runtime ended in exit 2 (fail-closed). A guard that is not installed
// must not brick the host. So:
//   - ThumbGate runtime missing / uninstalled / cannot start / times out  -> exit 0 (fail OPEN) + one stderr line.
//   - ThumbGate ran and DENIED the call                                  -> exit 2 (fail CLOSED), reason on stderr.
//   - Anything else ThumbGate allowed                                    -> exit 0.
// Real rule denials are never turned into allows: only the absence of a working ThumbGate opens the bridge.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 12000; // under Kiro's 15 s hook timeout, so the bridge answers before Kiro gives up
const RUNTIME_MISSING_RE = /gate runtime missing|could not install the release build|release channel build not installed|Cannot find module|MODULE_NOT_FOUND|ENOENT/i;

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function isExecutable(file) {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
}

function onPath(name, env) {
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (dir && isExecutable(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

/**
 * The command that runs gate-check, or null when no ThumbGate runtime is installed.
 * Order: THUMBGATE_BIN override, the stable shim ~/.thumbgate/bin/thumbgate-hook (only while its cached runtime
 * exists, because the shim itself exits 2 when the runtime is gone), the cached runtime CLI, thumbgate on PATH,
 * then a sibling cli.js when the bridge lives inside an installed package.
 */
function resolveRuntime(env = process.env) {
  if (env.THUMBGATE_BIN) return isExecutable(env.THUMBGATE_BIN) ? { cmd: env.THUMBGATE_BIN, args: [] } : null;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const runtimeDir = path.join(home, '.thumbgate', 'runtime', 'node_modules');
  const cached = path.join(runtimeDir, '.bin', 'thumbgate');
  const cachedCli = path.join(runtimeDir, 'thumbgate', 'bin', 'cli.js');
  const shim = path.join(home, '.thumbgate', 'bin', 'thumbgate-hook');
  if (isExecutable(shim) && (fs.existsSync(cached) || fs.existsSync(cachedCli))) return { cmd: shim, args: [] };
  if (fs.existsSync(cachedCli)) return { cmd: process.execPath, args: [cachedCli] };
  const onPathBin = onPath('thumbgate', env);
  if (onPathBin) {
    try {
      if (fs.realpathSync(onPathBin) === fs.realpathSync(shim) && !fs.existsSync(cachedCli)) return null;
    } catch { /* not the shim */ }
    return { cmd: onPathBin, args: [] };
  }
  const sibling = path.join(__dirname, '..', 'bin', 'cli.js');
  if (fs.existsSync(sibling) && fs.existsSync(path.join(__dirname, 'gates-engine.js'))) return { cmd: process.execPath, args: [sibling] };
  return null;
}

function isDeny(stdout, status) {
  if (status === 2) return true;
  const text = String(stdout || '');
  if (/"permissionDecision"\s*:\s*"deny"/.test(text)) return true;
  if (/"decision"\s*:\s*"block"/.test(text)) return true;
  return false;
}

function denyReason(stdout, stderr) {
  try {
    const parsed = JSON.parse(String(stdout || '').trim());
    const reason = (parsed.hookSpecificOutput && parsed.hookSpecificOutput.permissionDecisionReason) || parsed.reason;
    if (reason) return String(reason);
  } catch { /* fall through */ }
  return String(stderr || stdout || 'ThumbGate denied this call.').trim();
}

function failOpen(note) {
  process.stderr.write('ThumbGate bridge: ' + note + '; allowing this call (ThumbGate is not enforcing).\n');
  process.exit(0);
}

function main() {
  const input = readStdin();
  const env = process.env;
  const runtime = resolveRuntime(env);
  if (!runtime) return failOpen('ThumbGate runtime not found (uninstalled or not installed)');
  const timeout = Number(env.THUMBGATE_BRIDGE_TIMEOUT_MS) > 0 ? Number(env.THUMBGATE_BRIDGE_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  let r;
  try {
    r = spawnSync(runtime.cmd, runtime.args.concat(['gate-check']), { input, timeout, encoding: 'utf8', env });
  } catch (err) {
    return failOpen('ThumbGate runtime could not start (' + (err && err.code ? err.code : 'error') + ')');
  }
  if (!r || r.error) {
    const code = r && r.error && r.error.code;
    if (code === 'ETIMEDOUT') return failOpen('ThumbGate check timed out after ' + timeout + ' ms');
    return failOpen('ThumbGate runtime could not start (' + (code || 'error') + ')');
  }
  const combined = String(r.stdout || '') + '\n' + String(r.stderr || '');
  if (r.signal) return failOpen('ThumbGate check was killed (' + r.signal + ')');
  // The shim's own fail-closed exit 2 when its runtime is gone is not a rule denial.
  if (RUNTIME_MISSING_RE.test(combined) && !/"permissionDecisionReason"\s*:\s*"\[GATE:/.test(combined)) {
    return failOpen('ThumbGate runtime is missing');
  }
  if (isDeny(r.stdout, r.status)) {
    process.stderr.write(denyReason(r.stdout, r.stderr) + '\n');
    process.exit(2);
  }
  if (r.stdout) process.stdout.write(r.stdout);
  process.exit(0);
}

if (require.main === module) main();
module.exports = { resolveRuntime, isDeny, denyReason };
