'use strict';

/**
 * install-shim.js — Install a stable shim at ~/.thumbgate/bin/thumbgate-hook
 *
 * The shim is a tiny shell script that resolves the cached ThumbGate runtime
 * first, so hook commands in settings.local.json stay stable across projects
 * and agent restarts.
 *
 * The shim checks for a cached runtime binary first (fast path), and falls
 * installs the SHA-256-verified GitHub release channel tarball into the runtime dir (slow path, first-time
 * self-install), and falls back to `npx --yes thumbgate@latest` when that fails.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const SHIM_DIR = path.join(os.homedir(), '.thumbgate', 'bin');
const SHIM_PATH = path.join(SHIM_DIR, 'thumbgate-hook');
const RUNTIME_BIN = path.join(os.homedir(), '.thumbgate', 'runtime', 'node_modules', '.bin', 'thumbgate');

/**
 * The shim script. Key design choices:
 * - Uses `exec` to replace the shell process (no zombie processes)
 * - Fast path: if cached runtime binary exists, exec it directly
 * - Slow path: npx --yes thumbgate@latest (first-time auto-installs)
 * - No default self-mutation: background upgrades are opt-in via
 *   THUMBGATE_SHIM_AUTO_UPDATE=1 so source checkouts, enterprise pins, and
 *   dogfood runtimes cannot be overwritten by a hook side effect.
 */
function shimContent() {
  const escapedRuntimeBin = JSON.stringify(RUNTIME_BIN);
  const escapedRuntimeDir = JSON.stringify(path.join(os.homedir(), '.thumbgate', 'runtime'));
  const escapedStamp = JSON.stringify(path.join(os.homedir(), '.thumbgate', 'shim-latest-check'));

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
  # Once a day, detached: keep the cached runtime on npm latest. Runtimes older than 1.43.1 never check
  # on their own, so the shim does it. Opt out with THUMBGATE_NO_AUTO_UPDATE=1; skipped in CI.
  if [ "\${THUMBGATE_NO_AUTO_UPDATE:-0}" != "1" ] && [ "\${CI:-}" != "true" ] && [ "\${CI:-}" != "1" ]; then
    STAMP=${escapedStamp}
    if [ -z "$(find "$STAMP" -mtime -1 2>/dev/null)" ]; then
      touch "$STAMP" 2>/dev/null || true
      UPDATER="$RUNTIME_DIR/node_modules/thumbgate/scripts/runtime-auto-update.js"
      if [ -f "$UPDATER" ] && grep -q -e '--check-latest' "$UPDATER" 2>/dev/null; then
        ( nohup node "$UPDATER" --check-latest "$RUNTIME_DIR" >/dev/null 2>&1 & ) 2>/dev/null || true
      else
        ( nohup npm install --prefix "$RUNTIME_DIR" --no-save --omit=dev --no-audit --no-fund thumbgate@latest >/dev/null 2>&1 & ) 2>/dev/null || true
      fi
    fi
  fi
  # Optional background upgrade. Disabled by default so hooks never mutate a
  # source checkout, enterprise pin, or dogfood runtime behind the operator's back.
  if [ "\${THUMBGATE_SHIM_AUTO_UPDATE:-0}" = "1" ]; then
    ( nohup npm install --prefix "$RUNTIME_DIR" --no-save --omit=dev thumbgate@latest >/dev/null 2>&1 & ) 2>/dev/null || true
  fi
  exec "$RUNTIME_BIN" "$@"
fi

# Slow path: no cached binary. Prefer the GitHub release channel (SHA-256 checked, the same check
# public/install.sh makes) because npm's \`latest\` can sit on an old build while publishing is stuck.
# Any problem falls through to npm. Opt out with THUMBGATE_UPDATE_CHANNEL=0.
channel_install() {
  [ "\${THUMBGATE_UPDATE_CHANNEL:-1}" != "0" ] || return 1
  BASE="\${THUMBGATE_CHANNEL_BASE_URL:-https://github.com/IgorGanapolsky/ThumbGate/releases/download/channel-github}"
  case "$BASE" in https://*) ;; *) return 1 ;; esac
  command -v curl >/dev/null 2>&1 || return 1
  command -v npm >/dev/null 2>&1 || return 1
  mkdir -p "$(dirname "$RUNTIME_DIR")" || return 1
  STAGE="$(mktemp -d "$(dirname "$RUNTIME_DIR")/shim-stage.XXXXXX")" || return 1
  channel_fetch() { curl -fsSL --retry 2 --connect-timeout 10 --max-time 120 --proto =https --proto-redir =https --tlsv1.2 -o "$2" "$1"; }
  channel_sha() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
    else node -e 'const c=require("crypto"),f=require("fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$1"
    fi
  }
  channel_fetch "$BASE/latest.txt" "$STAGE/latest.txt" || { rm -rf "$STAGE"; return 1; }
  VERSION="$(cut -d' ' -f1 "$STAGE/latest.txt" | head -n 1)"
  POINTER="$(cut -d' ' -f2 "$STAGE/latest.txt" | head -n 1 | tr 'A-F' 'a-f')"
  printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { rm -rf "$STAGE"; return 1; }
  printf '%s' "$POINTER" | grep -Eq '^[0-9a-f]{64}$' || { rm -rf "$STAGE"; return 1; }
  channel_fetch "$BASE/thumbgate-$VERSION.tgz" "$STAGE/pkg.tgz" || { rm -rf "$STAGE"; return 1; }
  channel_fetch "$BASE/thumbgate-$VERSION.tgz.sha256" "$STAGE/pkg.sha256" || { rm -rf "$STAGE"; return 1; }
  WANT="$(cut -d' ' -f1 "$STAGE/pkg.sha256" | head -n 1 | tr 'A-F' 'a-f')"
  GOT="$(channel_sha "$STAGE/pkg.tgz" | tr 'A-F' 'a-f')"
  if [ "$WANT" != "$POINTER" ] || [ "$GOT" != "$WANT" ]; then rm -rf "$STAGE"; return 1; fi
  npm install --prefix "$STAGE/rt" --no-save --omit=dev --no-audit --no-fund --loglevel=error "$STAGE/pkg.tgz" >/dev/null 2>&1 || { rm -rf "$STAGE"; return 1; }
  [ -x "$STAGE/rt/node_modules/.bin/thumbgate" ] || { rm -rf "$STAGE"; return 1; }
  # Another hook may have finished first; keep its runtime.
  if [ ! -x "$RUNTIME_BIN" ]; then
    rm -rf "$RUNTIME_DIR"
    mv "$STAGE/rt" "$RUNTIME_DIR" || { rm -rf "$STAGE"; return 1; }
  fi
  rm -rf "$STAGE"
  [ -x "$RUNTIME_BIN" ]
}

if channel_install; then
  exec "$RUNTIME_BIN" "$@"
fi

# Fallback: install + exec via npx
mkdir -p "$RUNTIME_DIR"
exec npx --yes --package thumbgate@latest -- thumbgate "$@"
`;
}

function installShim() {
  fs.mkdirSync(SHIM_DIR, { recursive: true });
  fs.writeFileSync(SHIM_PATH, shimContent(), { mode: 0o755 });
  return SHIM_PATH;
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
  shimInstalled,
  shimPath,
  shimContent,
  SHIM_DIR,
  SHIM_PATH,
};
