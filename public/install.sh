#!/bin/sh
# ThumbGate installer that does not use the npm registry for ThumbGate itself.
#
#   curl -fsSL https://thumbgate.ai/install.sh | sh
#   curl -fsSL https://thumbgate.ai/install.sh | THUMBGATE_VERSION=1.94.4 sh
#
# It downloads the release tarball that .github/workflows/publish-github-tarball.yml attaches to the
# `channel-github` GitHub release, checks its SHA-256 against the value published next to it, and runs
# `npm install -g` on the local file. ThumbGate's own dependencies still come from the npm registry.
#
# Environment:
#   THUMBGATE_VERSION   x.y.z to pin (default: the newest version listed in latest.txt)
#   THUMBGATE_BASE_URL  override the download base (for mirrors and tests)
#   THUMBGATE_PREFIX    npm --prefix for the install (default: npm's global prefix)
#   THUMBGATE_DRY_RUN=1 download and verify only; do not install
set -eu

REPO="IgorGanapolsky/ThumbGate"
BASE="${THUMBGATE_BASE_URL:-https://github.com/${REPO}/releases/download/channel-github}"

say() { printf '%s\n' "thumbgate-install: $*" >&2; }
die() { say "error: $*"; exit 1; }

command -v node >/dev/null 2>&1 || die "Node.js 18.18 or newer is required (https://nodejs.org)."
command -v npm >/dev/null 2>&1 || die "npm is required (it ships with Node.js)."
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>18||(a===18&&b>=18)?0:1)' \
  || die "Node.js 18.18 or newer is required (found $(node -v))."

if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --retry 3 --connect-timeout 15 -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -q -O "$2" "$1"; }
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
trap 'rm -rf "$TMP"' EXIT INT TERM

VERSION="${THUMBGATE_VERSION:-}"
if [ -z "$VERSION" ]; then
  say "looking up the newest release"
  fetch "${BASE}/latest.txt" "$TMP/latest.txt" || die "could not read ${BASE}/latest.txt"
  VERSION="$(cut -d' ' -f1 "$TMP/latest.txt" | head -n 1)"
fi
case "$VERSION" in
  *[!0-9.]*|"") die "unexpected version '$VERSION'" ;;
esac
printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "unexpected version '$VERSION'"

FILE="thumbgate-${VERSION}.tgz"
say "downloading ${FILE}"
fetch "${BASE}/${FILE}" "$TMP/${FILE}" || die "could not download ${BASE}/${FILE}"
fetch "${BASE}/${FILE}.sha256" "$TMP/${FILE}.sha256" || die "could not download ${BASE}/${FILE}.sha256"

WANT="$(cut -d' ' -f1 "$TMP/${FILE}.sha256" | head -n 1)"
GOT="$(sha256_of "$TMP/${FILE}")"
[ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || die "SHA-256 mismatch for ${FILE} (expected ${WANT:-none}, got ${GOT}). Nothing was installed."
say "SHA-256 verified (${GOT})"

if [ "${THUMBGATE_DRY_RUN:-}" = "1" ]; then
  say "dry run: verified thumbgate ${VERSION}, not installing"
  exit 0
fi

set -- install -g --no-audit --no-fund --loglevel=error
[ -n "${THUMBGATE_PREFIX:-}" ] && set -- "$@" --prefix "$THUMBGATE_PREFIX"

say "installing thumbgate ${VERSION} (dependencies come from the npm registry)"
if ! npm "$@" "$TMP/${FILE}"; then
  # npm 12 refuses dependency install scripts nobody approved. ThumbGate's hooks need none of them, but
  # better-sqlite3 wants its native build, so retry without scripts and then try to build it.
  say "retrying without install scripts"
  npm "$@" --ignore-scripts "$TMP/${FILE}" || die "npm install failed"
  npm rebuild -g ${THUMBGATE_PREFIX:+--prefix "$THUMBGATE_PREFIX"} better-sqlite3 --ignore-scripts=false --loglevel=error >/dev/null 2>&1 || true
fi

say "installed thumbgate ${VERSION}. Next: run  thumbgate init"
