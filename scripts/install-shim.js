'use strict';

/**
 * install-shim.js — Install a stable shim at ~/.thumbgate/bin/thumbgate-hook
 *
 * The shim is a tiny shell script that resolves the cached ThumbGate runtime
 * first, so hook commands in settings.local.json stay stable across projects
 * and agent restarts.
 *
 * The shim checks for a cached runtime binary first (fast path). Without one (slow path, first-time
 * self-install) it installs the SHA-256-verified GitHub release channel tarball into the runtime dir, and
 * stops with an install hint when that fails (no npm registry route).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const SHIM_DIR = path.join(os.homedir(), '.thumbgate', 'bin');
const SHIM_PATH = path.join(SHIM_DIR, 'thumbgate-hook');
// A shim never installs a channel build older than the package that wrote it.
const MIN_VERSION = require('../package.json').version.split('-')[0];
const RUNTIME_BIN = path.join(os.homedir(), '.thumbgate', 'runtime', 'node_modules', '.bin', 'thumbgate');

/**
 * The shim script. Key design choices:
 * - Uses `exec` to replace the shell process (no zombie processes)
 * - Fast path: if cached runtime binary exists, exec it directly
 * - Slow path: verified release channel tarball, then an install hint
 * - No registry upgrades: the shim never runs `npm install thumbgate@latest`; the runtime updates itself from the
 *   GitHub release channel (scripts/runtime-auto-update.js), and `thumbgate update` does the same on demand.
 */
function shimContent() {
  const escapedRuntimeBin = JSON.stringify(RUNTIME_BIN);
  const escapedRuntimeDir = JSON.stringify(path.join(os.homedir(), '.thumbgate', 'runtime'));
  const escapedStamp = JSON.stringify(path.join(os.homedir(), '.thumbgate', 'shim-latest-check'));
  const escapedFail = JSON.stringify(path.join(os.homedir(), '.thumbgate', 'channel-fail'));
  const escapedLock = JSON.stringify(path.join(os.homedir(), '.thumbgate', 'channel-install.lockfile'));

  return `#!/usr/bin/env bash
# ThumbGate hook shim — DO NOT EDIT
# Installed by: thumbgate init
# Purpose: stable hook entry point that runs the cached ThumbGate runtime
# Pattern: Volta-style stable shim (see https://volta.sh)

set -euo pipefail

RUNTIME_BIN=${escapedRuntimeBin}
RUNTIME_DIR=${escapedRuntimeDir}

# Fast path: cached runtime binary exists and is executable
if [ -x "$RUNTIME_BIN" ]; then
  # Once a day, detached: keep the cached runtime current. Runtimes older than 1.43.1 never check
  # on their own, so the shim does it. Opt out with THUMBGATE_NO_AUTO_UPDATE=1; skipped in CI.
  if [ "\${THUMBGATE_NO_AUTO_UPDATE:-0}" != "1" ] && [ "\${CI:-}" != "true" ] && [ "\${CI:-}" != "1" ]; then
    STAMP=${escapedStamp}
    if [ -z "$(find "$STAMP" -mtime -1 2>/dev/null)" ]; then
      touch "$STAMP" 2>/dev/null || true
      UPDATER="$RUNTIME_DIR/node_modules/thumbgate/scripts/runtime-auto-update.js"
      if [ -f "$UPDATER" ] && grep -q -e '--check-latest' "$UPDATER" 2>/dev/null; then
        ( nohup node "$UPDATER" --check-latest "$RUNTIME_DIR" >/dev/null 2>&1 & ) 2>/dev/null || true
      fi
    fi
  fi
  exec "$RUNTIME_BIN" "$@"
fi

# Slow path: no cached binary. Prefer the GitHub release channel (SHA-256 checked, like public/install.sh) because
# npm's \`latest\` can sit on an old build while publishing is stuck. The channel address is fixed in this file on
# purpose: an environment variable must not be able to point a silent hook at another host. Opt out with
# THUMBGATE_UPDATE_CHANNEL=0. A failure pauses channel tries for 60 minutes.
CHANNEL_BASE="https://github.com/IgorGanapolsky/ThumbGate/releases/download/channel-github"
CHANNEL_FLOOR=${JSON.stringify(MIN_VERSION)}
CHANNEL_FAIL=${escapedFail}
CHANNEL_LOCK=${escapedLock}
CHANNEL_STAGE=""

CHANNEL_LOCKED=0

# Creates the lock file $1. Succeeds for one caller only: with noclobber bash opens it with O_EXCL. mkdir is no lock,
# because the uutils mkdir of Ubuntu 26.04 reports success to two callers at once.
channel_take() { ( set -C; : > "$1" ) 2>/dev/null; }

# Removes a lock older than 10 minutes, left by a killed hook. find checks the age and deletes in one process, so a slow
# rm cannot hit a lock that was taken again in between. BSD find deletes only names without a slash, hence the cd.
channel_expire() { ( cd "$(dirname "$1")" && find "$(basename "$1")" -maxdepth 0 -mmin +10 -delete ) 2>/dev/null || true; }

channel_cleanup() {
  [ -z "$CHANNEL_STAGE" ] || rm -rf "$CHANNEL_STAGE"
  CHANNEL_STAGE=""
  # Only the hook that took the lock may release it.
  if [ "$CHANNEL_LOCKED" = "1" ]; then rm -f "$CHANNEL_LOCK" 2>/dev/null || true; CHANNEL_LOCKED=0; fi
}

channel_fetch() {
  curl -fsSL --retry 2 --connect-timeout 10 --max-time 120 --max-filesize 83886080 \
    --proto =https --proto-redir =https --tlsv1.2 -o "$2" "$1" </dev/null
}

channel_sha() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else node -e 'const c=require("crypto"),f=require("fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$1"
  fi
}

channel_native_ok() {
  node -e 'new (require("module").createRequire(process.argv[1] + "/package.json")("better-sqlite3"))(":memory:").close()' "$1" >/dev/null 2>&1
}

# A hook that did not get the lock waits for the installer to finish (bounded) so it runs the same build.
channel_wait_for_runtime() {
  WAITED=0
  while [ "$WAITED" -lt "\${THUMBGATE_SHIM_WAIT_SECS:-45}" ]; do
    [ ! -x "$RUNTIME_BIN" ] || return 0
    [ -e "$CHANNEL_LOCK" ] || break  # Recheck the binary after observing lock release.
    sleep 1
    WAITED=$((WAITED + 1))
  done
  [ -x "$RUNTIME_BIN" ]
}

STATE_ONLY=0

# True when the runtime dir holds only ThumbGate state files: every entry is a regular file, and none is package.json or .git.
runtime_state_only() {
  [ -d "$RUNTIME_DIR" ] || return 1
  [ -z "$(find "$RUNTIME_DIR" -mindepth 1 -maxdepth 1 ! -type f -print 2>/dev/null | head -n 1)" ] || return 1
  [ ! -e "$RUNTIME_DIR/package.json" ] || return 1
  [ ! -e "$RUNTIME_DIR/.git" ] || return 1
  return 0
}

channel_install() {
  [ "\${THUMBGATE_UPDATE_CHANNEL:-1}" != "0" ] || return 1
  command -v curl >/dev/null 2>&1 || return 1
  command -v npm >/dev/null 2>&1 || return 1
  command -v node >/dev/null 2>&1 || return 1
  # Two hooks can both see an expired lock. Serialize the age check and removal
  # so a delayed second removal cannot take the next installer's fresh lock.
  if [ -e "$CHANNEL_LOCK" ]; then
    REAPER="$CHANNEL_LOCK.reap"
    # A killed reaper must not prevent future recovery.
    channel_expire "$REAPER"
    if channel_take "$REAPER"; then
      channel_expire "$CHANNEL_LOCK"
      rm -f "$REAPER" 2>/dev/null || true
    fi
  fi
  # While an installer holds the lock the stamp is its own attempt marker, so a later hook waits for it.
  if [ -n "$(find "$CHANNEL_FAIL" -mmin -60 2>/dev/null)" ]; then
    channel_wait_for_runtime; return $?
  fi
  PARENT="$(dirname "$RUNTIME_DIR")"
  mkdir -p "$PARENT" || return 1
  # One installer at a time. The others wait for it, then use its runtime.
  if ! channel_take "$CHANNEL_LOCK"; then channel_wait_for_runtime; return $?; fi
  CHANNEL_LOCKED=1
  trap channel_cleanup EXIT
  trap 'channel_cleanup; exit 130' INT
  trap 'channel_cleanup; exit 143' TERM
  find "$PARENT" -maxdepth 1 -name 'shim-stage.*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true
  # Another hook finished between our fast-path check and the lock: use its runtime.
  [ ! -x "$RUNTIME_BIN" ] || return 0
  # Checked under the lock. Never replace a runtime this function did not create: a symlink, a source checkout, an
  # enterprise pin and a directory another install is filling are all left alone. An empty directory is replaced.
  [ ! -L "$RUNTIME_DIR" ] || return 1
  if [ -e "$RUNTIME_DIR" ]; then
    if ! rmdir "$RUNTIME_DIR" 2>/dev/null; then
      # ThumbGate keeps its own state files (active-project.json, statusline-context.json, ...) in the runtime dir, so a
      # machine that never installed the runtime still has a non-empty runtime dir. That is not an install: remember it,
      # install, and swap the new runtime in. The state files stay in place until the runtime is ready, so a hook killed
      # mid-install loses nothing. Anything else (a subdirectory such as node_modules, a package.json, a .git, a symlink)
      # is left alone as before.
      runtime_state_only || return 1
      STATE_ONLY=1
    fi
  fi
  CHANNEL_STAGE="$(mktemp -d "$PARENT/shim-stage.XXXXXX")" || return 1
  # The pause stamp is written before the attempt and cleared on success, so a hook killed mid-install (an agent
  # timeout) does not retry the same long install on every call.
  touch "$CHANNEL_FAIL" 2>/dev/null || true
  if channel_fetch_and_install; then rm -f "$CHANNEL_FAIL"; return 0; fi
  [ ! -x "$RUNTIME_BIN" ] || { rm -f "$CHANNEL_FAIL"; return 0; }
  return 1
}

channel_fetch_and_install() {
  channel_fetch "$CHANNEL_BASE/latest.txt" "$CHANNEL_STAGE/latest.txt" || return 1
  VERSION="$(cut -d' ' -f1 "$CHANNEL_STAGE/latest.txt" | head -n 1)" || return 1
  POINTER="$(cut -d' ' -f2 "$CHANNEL_STAGE/latest.txt" | head -n 1 | tr 'A-F' 'a-f')" || return 1
  printf '%s' "$VERSION" | grep -Eq '^[0-9]+[.][0-9]+[.][0-9]+$' || return 1
  printf '%s' "$POINTER" | grep -Eq '^[0-9a-f]{64}$' || return 1
  # Never install a build older than the one that wrote this shim.
  node -e 'const p=(v)=>v.split(".").map(Number);const [a,b]=[p(process.argv[1]),p(process.argv[2])];for(let i=0;i<3;i++){if(a[i]!==b[i])process.exit(a[i]>b[i]?0:1)}process.exit(0)' "$VERSION" "$CHANNEL_FLOOR" || return 1
  channel_fetch "$CHANNEL_BASE/thumbgate-$VERSION.tgz" "$CHANNEL_STAGE/pkg.tgz" || return 1
  channel_fetch "$CHANNEL_BASE/thumbgate-$VERSION.tgz.sha256" "$CHANNEL_STAGE/pkg.sha256" || return 1
  WANT="$(cut -d' ' -f1 "$CHANNEL_STAGE/pkg.sha256" | head -n 1 | tr 'A-F' 'a-f')" || return 1
  GOT="$(channel_sha "$CHANNEL_STAGE/pkg.tgz" | tr 'A-F' 'a-f')" || return 1
  [ "$WANT" = "$POINTER" ] || return 1
  [ "$GOT" = "$WANT" ] || return 1
  if command -v timeout >/dev/null 2>&1; then NPM="timeout 240 npm"; else NPM="npm"; fi
  $NPM install --prefix "$CHANNEL_STAGE/rt" --no-save --omit=dev --no-audit --no-fund --loglevel=error "$CHANNEL_STAGE/pkg.tgz" >/dev/null 2>&1 </dev/null || return 1
  PKG="$CHANNEL_STAGE/rt/node_modules/thumbgate"
  if ! channel_native_ok "$PKG"; then
    # npm 12 skips dependency install scripts, which leaves better-sqlite3 without its binary (as in public/install.sh).
    # npm hoists better-sqlite3 to the install root, so repair it there.
    ROOT="$CHANNEL_STAGE/rt"
    (cd "$ROOT/node_modules/better-sqlite3" 2>/dev/null && PATH="$ROOT/node_modules/.bin:$PATH" prebuild-install >/dev/null 2>&1 </dev/null) \
      || (cd "$ROOT" && $NPM rebuild better-sqlite3 --ignore-scripts=false --loglevel=error >/dev/null 2>&1 </dev/null) || true
  fi
  channel_native_ok "$PKG" || return 1
  [ -x "$CHANNEL_STAGE/rt/node_modules/.bin/thumbgate" ] || return 1
  # The install above takes about 20 seconds. Something else (an MCP launcher running mkdir -p, a state writer) may have created
  # the runtime dir meanwhile, so look again: an empty or state-only dir is filled in, anything else stays. It is never removed
  # here, because a state writer can be between its mkdir and its write.
  if [ "$STATE_ONLY" != "1" ] && [ -e "$RUNTIME_DIR" ]; then
    [ ! -L "$RUNTIME_DIR" ] || return 1
    runtime_state_only || return 1
    STATE_ONLY=1
  fi
  # Under the lock, with the target absent: a rename, never a move into an existing directory.
  if [ "$STATE_ONLY" != "1" ]; then [ ! -e "$RUNTIME_DIR" ] || return 1; fi
  if [ "$STATE_ONLY" = "1" ]; then
    # Move only the installed packages into the existing runtime dir. The directory itself, and every state file in it,
    # stays where it is, so concurrent state writers and a killed hook cannot lose or roll back state.
    [ ! -e "$RUNTIME_DIR/node_modules" ] || return 1
    mv "$CHANNEL_STAGE/rt/node_modules" "$RUNTIME_DIR/node_modules" || return 1
  else
    mv "$CHANNEL_STAGE/rt" "$RUNTIME_DIR" || return 1
  fi
  [ -x "$RUNTIME_BIN" ]
}

if channel_install; then
  channel_cleanup
  trap - EXIT INT TERM
  exec "$RUNTIME_BIN" "$@"
fi
channel_cleanup
trap - EXIT INT TERM
if [ "\${THUMBGATE_UPDATE_CHANNEL:-1}" != "0" ]; then
  printf '%s\n' "thumbgate: release channel build not installed." >&2
fi

# No npm registry fallback: the registry is not a ThumbGate install route. Tell the person how to install instead.
printf '%s\n' "thumbgate: could not install the release build. Run: curl -fsSL https://thumbgate.ai/install.sh | sh" >&2
# Fail closed by default (issue #6338): exit 1 is a non-blocking error to Claude Code, so the tool call would run
# unchecked. Exit 2 blocks it. Read-only tools (Read, Grep, Glob, LS, WebSearch, TodoWrite) still pass so the agent can
# look around and tell the person to repair; every shell, write, edit, fetch and MCP call is blocked until the runtime
# is back. THUMBGATE_FAIL_MODE=open restores the old fail-open behaviour.
if [ "\${THUMBGATE_FAIL_MODE:-closed}" != "open" ] && [ "\${1:-}" = "gate-check" ]; then
  PAYLOAD="$(head -c 65536 2>/dev/null || true)"
  if printf '%s' "$PAYLOAD" | grep -Eq '"tool_name"[[:space:]]*:[[:space:]]*"(Read|Grep|Glob|LS|NotebookRead|WebSearch|TodoWrite|TodoRead)"'; then
    exit 0
  fi
  printf '%s\n' "thumbgate: gate runtime missing, blocking this tool call (fail-closed; THUMBGATE_FAIL_MODE=open to allow). Repair: curl -fsSL https://thumbgate.ai/install.sh | sh" >&2
  exit 2
fi
exit 1
`;
}

function installShim() {
  fs.mkdirSync(SHIM_DIR, { recursive: true });
  // Written beside the target and renamed over it, so a hook that runs meanwhile never sees a partial script.
  const next = `${SHIM_PATH}.${process.pid}.next`;
  fs.writeFileSync(next, shimContent(), { mode: 0o755 });
  fs.chmodSync(next, 0o755); // `mode` above applies to a new file only
  fs.renameSync(next, SHIM_PATH);
  return SHIM_PATH;
}

/**
 * Run the launcher once so it installs the verified runtime while a person is waiting for `init`, not inside a timed hook.
 * Skipped when a runtime exists, in CI and tests, on Windows (the launcher is a Bash script) and with THUMBGATE_UPDATE_CHANNEL=0.
 */
function prepareRuntime({ env = process.env, platform = process.platform, shim = SHIM_PATH, runtimeBin = RUNTIME_BIN, run = spawnSync, timeout = 5 * 60 * 1000 } = {}) {
  if (platform === 'win32' || env.CI || env.NODE_TEST_CONTEXT || env.THUMBGATE_UPDATE_CHANNEL === '0' || fs.existsSync(runtimeBin)) return { ok: true, ran: false };
  // An earlier failure pauses downloads for an hour. A person running init again wants a new try now.
  const root = path.dirname(path.dirname(shim));
  const lock = path.join(root, 'channel-install.lock');
  fs.rmSync(path.join(root, 'channel-fail'), { force: true });
  // A lock that is already there belongs to another hook's installer, which may still be working after this launcher stops.
  const ownLock = !fs.existsSync(lock);
  console.error('Preparing ThumbGate (one time, about 30 seconds)...');
  // Its own process group: a signal to the launcher alone waits for a stuck npm. SIGKILL skips the
  // launcher's own cleanup, so on timeout stop the whole group, then remove its partial download and its lock.
  const r = run(shim, ['version'], { stdio: 'ignore', timeout, killSignal: 'SIGKILL', detached: true, env });
  if (r.error && r.error.code === 'ETIMEDOUT') {
    try { process.kill(-r.pid, 'SIGKILL'); } catch { /* already gone */ }
    if (ownLock) {
      for (const name of fs.readdirSync(root)) if (name.startsWith('shim-stage.')) fs.rmSync(path.join(root, name), { recursive: true, force: true });
      fs.rmSync(lock, { recursive: true, force: true });
    }
  }
  return { ok: r.status === 0 && fs.existsSync(runtimeBin), ran: true };
}

function shimInstalled() {
  try {
    return fs.existsSync(SHIM_PATH) && (fs.statSync(SHIM_PATH).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function shimPath() {
  return SHIM_PATH;
}

module.exports = {
  installShim,
  prepareRuntime,
  shimInstalled,
  shimPath,
  shimContent,
  SHIM_DIR,
  SHIM_PATH,
};
