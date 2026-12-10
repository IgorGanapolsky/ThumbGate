#!/bin/sh
# ThumbGate installer that does not use the npm registry for ThumbGate itself.
#
#   curl -fsSL https://thumbgate.ai/install.sh | sh
#   curl -fsSL https://thumbgate.ai/install.sh | THUMBGATE_VERSION=1.94.4 sh
#
# It downloads the release tarball that .github/workflows/publish-github-tarball.yml attaches to the
# `channel-github` GitHub release, checks its SHA-256 against the value published next to it, and runs
# `npm install -g` on the local file. ThumbGate's own dependencies still come from the npm registry.
# Needs: Node.js 18.18+, npm, and curl or wget. macOS and Linux (POSIX sh); on Windows use WSL.
#
# Environment:
#   THUMBGATE_VERSION   x.y.z to pin (default: the newest version listed in latest.txt)
#   THUMBGATE_BASE_URL  override the download base (mirrors and tests): https:// or file:// only.
#   THUMBGATE_REQUIRE_NATIVE=1  fail instead of warn when better-sqlite3 does not load (used by CI)
#   THUMBGATE_PREFIX    npm --prefix for the install (default: npm's global prefix)
#   THUMBGATE_DRY_RUN=1 download and verify only; do not install
#
# The whole script lives in main() and runs on the last line, so a truncated download runs nothing.

set -eu

main() {
  REPO="IgorGanapolsky/ThumbGate"
  BASE="${THUMBGATE_BASE_URL:-https://github.com/${REPO}/releases/download/channel-github}"

  say() { printf '%s\n' "thumbgate-install: $*" >&2; }
  die() { say "error: $*"; exit 1; }

  command -v node >/dev/null 2>&1 || die "Node.js 18.18 or newer is required (https://nodejs.org)."
  command -v npm >/dev/null 2>&1 || die "npm is required (it ships with Node.js)."
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>18||(a===18&&b>=18)?0:1)' \
    || die "Node.js 18.18 or newer is required (found $(node -v))."

  case "${THUMBGATE_BASE_URL:-https://}" in
    https://*|file://*) ;;
    *) die "THUMBGATE_BASE_URL must start with https:// or file://" ;;
  esac
  # Downloads are HTTPS only, redirects included. Only a file:// base URL (tests, mirrors) turns that off.
  PROTO="--proto =https --proto-redir =https --tlsv1.2"
  case "${THUMBGATE_BASE_URL:-}" in file://*) PROTO="" ;; esac
  if command -v curl >/dev/null 2>&1; then
    # shellcheck disable=SC2086
    fetch() { curl -fsSL --retry 3 --connect-timeout 15 $PROTO -o "$2" "$1"; }
  elif command -v wget >/dev/null 2>&1; then
    fetch() { wget --https-only -q -O "$2" "$1"; }  # wget cannot read file:// mirrors
  else
    die "curl or wget is required."
  fi

  sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
    else node -e 'const c=require("crypto"),f=require("fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$1"
    fi
  }

  TMP="$(mktemp -d "${TMPDIR:-/tmp}/thumbgate-install.XXXXXX")"
  case "$TMP" in /*) ;; *) TMP="$PWD/$TMP" ;; esac  # npm reads a relative path as a GitHub user/repo
  trap 'rm -rf "$TMP"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  VERSION="${THUMBGATE_VERSION:-}"
  POINTER_SHA=""
  if [ -z "$VERSION" ]; then
    say "looking up the newest release"
    fetch "${BASE}/latest.txt" "$TMP/latest.txt" || die "could not read ${BASE}/latest.txt"
    VERSION="$(cut -d' ' -f1 "$TMP/latest.txt" | head -n 1)"
    POINTER_SHA="$(cut -d' ' -f2 "$TMP/latest.txt" | head -n 1 | tr 'A-F' 'a-f')"
  fi
  case "$VERSION" in *[!0-9.]*|"") die "unexpected version '$VERSION'" ;; esac
  printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "unexpected version '$VERSION'"

  FILE="thumbgate-${VERSION}.tgz"
  say "downloading ${FILE}"
  fetch "${BASE}/${FILE}" "$TMP/${FILE}" || die "could not download ${BASE}/${FILE}"
  fetch "${BASE}/${FILE}.sha256" "$TMP/${FILE}.sha256" || die "could not download ${BASE}/${FILE}.sha256"

  WANT="$(cut -d' ' -f1 "$TMP/${FILE}.sha256" | head -n 1 | tr 'A-F' 'a-f')"
  GOT="$(sha256_of "$TMP/${FILE}" | tr 'A-F' 'a-f')"
  if [ -n "$POINTER_SHA" ] && [ "$POINTER_SHA" != "$WANT" ]; then
    die "latest.txt and ${FILE}.sha256 disagree. Nothing was installed."
  fi
  [ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || die "SHA-256 mismatch for ${FILE} (expected ${WANT:-none}, got ${GOT}). Nothing was installed."
  say "SHA-256 verified (${GOT})"

  if [ "${THUMBGATE_DRY_RUN:-}" = "1" ]; then
    say "dry run: verified thumbgate ${VERSION}, not installing"
    return 0
  fi

  set -- install -g --no-audit --no-fund --loglevel=error
  [ -n "${THUMBGATE_PREFIX:-}" ] && set -- "$@" --prefix "$THUMBGATE_PREFIX"

  say "installing thumbgate ${VERSION} (dependencies come from the npm registry)"
  ERR="$TMP/npm.err"
  if ! npm "$@" "$TMP/${FILE}" 2>"$ERR"; then
    # Retry without scripts only when npm refused scripts nobody approved (the npm 12 default). Any other
    # failure (permissions, network, bad tarball) is reported as it is.
    if grep -Eqi 'EALLOWSCRIPTS|allow-scripts' "$ERR"; then
      say "npm refused dependency install scripts; retrying without them and rebuilding better-sqlite3"
      npm "$@" --ignore-scripts "$TMP/${FILE}" || die "npm install failed"
    else
      cat "$ERR" >&2
      die "npm install failed"
    fi
  fi

  PKGDIR="$(npm root -g ${THUMBGATE_PREFIX:+--prefix "$THUMBGATE_PREFIX"})/thumbgate"
  native_ok() { node -e 'const D=require("module").createRequire(process.argv[1] + "/package.json")("better-sqlite3");new D(":memory:").close()' "$PKGDIR" >/dev/null 2>&1; }
  if ! native_ok; then
    # npm 12 skips dependency install scripts without saying so, which leaves better-sqlite3 without its binary
    # (and refuses --allow-scripts in this scope). Fetch the prebuilt binary the way its own install script does,
    # then fall back to npm's rebuild (npm 11 and older), then check again.
    say "building better-sqlite3 (npm skipped its install script)"
    (cd "$PKGDIR/node_modules/better-sqlite3" && PATH="$PKGDIR/node_modules/.bin:$PATH" prebuild-install >/dev/null 2>&1) \
      || (cd "$PKGDIR" && npm rebuild better-sqlite3 --ignore-scripts=false --loglevel=error) \
      || say "warning: could not build better-sqlite3"
  fi
  if ! native_ok; then
    [ "${THUMBGATE_REQUIRE_NATIVE:-}" = "1" ] && die "better-sqlite3 did not load"
    say "warning: better-sqlite3 did not load; ThumbGate will run with reduced features until it is rebuilt"
  fi

  say "installed thumbgate ${VERSION}. Next: run  thumbgate init"
}

main "$@"
