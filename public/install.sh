#!/bin/sh
# Install a portable ThumbGate archive for macOS or Linux. Requires Node 22.13+ and tar.
# --version X.Y.Z pins a build. --channel stable applies a 24-hour delay.
# THUMBGATE_PREFIX defaults to ~/.local. Use THUMBGATE_DRY_RUN=1 to verify only.
# THUMBGATE_BASE_URL accepts an HTTPS release directory or an absolute file URL.
set -eu

die_early() { printf '%s\n' "thumbgate-install: error: $*" >&2; exit 1; }

main() {
  REPO="IgorGanapolsky/ThumbGate"
  BASE="${THUMBGATE_BASE_URL:-https://github.com/${REPO}/releases/download/channel-portable}"

  CHANNEL="${THUMBGATE_CHANNEL:-latest}"
  PIN="${THUMBGATE_VERSION:-}"
  while [ $# -gt 0 ]; do
    case "$1" in
      --version) [ $# -ge 2 ] || die_early "--version needs a value"; PIN="$2"; shift 2 ;;
      --version=*) PIN="${1#--version=}"; shift ;;
      --channel) [ $# -ge 2 ] || die_early "--channel needs a value"; CHANNEL="$2"; shift 2 ;;
      --channel=*) CHANNEL="${1#--channel=}"; shift ;;
      *) die_early "unknown option '$1' (use --version X.Y.Z or --channel stable)" ;;
    esac
  done
  case "$CHANNEL" in latest|stable) ;; *) die_early "channel must be latest or stable" ;; esac

  say() { printf '%s\n' "thumbgate-install: $*" >&2; }
  die() { say "error: $*"; exit 1; }

  command -v node >/dev/null 2>&1 || die "Node.js 22.13 or newer is required (https://nodejs.org)."
  command -v tar >/dev/null 2>&1 || die "tar is required."
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' \
    || die "Node.js 22.13 or newer is required (found $(node -v))."

  case "${THUMBGATE_BASE_URL:-https://}" in
    https://*|file://*) ;;
    *) die "THUMBGATE_BASE_URL must start with https:// or file://" ;;
  esac
  # Downloads are HTTPS only, redirects included. Only a file:// base URL (tests, mirrors) turns that off.
  PROTO="--proto =https --proto-redir =https --tlsv1.2"
  case "${THUMBGATE_BASE_URL:-}" in file://*) PROTO="" ;; esac
  if [ -z "$PROTO" ]; then
    fetch() { case "$1" in file:///*) cp "${1#file://}" "$2" ;; *) die "Use an absolute local path or supply the release listing." ;; esac; }
  elif command -v curl >/dev/null 2>&1; then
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
  case "$TMP" in /*) ;; *) TMP="$PWD/$TMP" ;; esac
  trap 'rm -rf "$TMP"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  VERSION="$PIN"
  POINTER_SHA=""
  if [ -z "$VERSION" ] && [ "$CHANNEL" = "stable" ]; then
    say "looking up the newest release that is at least 24 hours old"
    # The release listing has each tarball's upload time. THUMBGATE_RELEASE_JSON is for tests.
    if [ -n "${THUMBGATE_RELEASE_JSON:-}" ]; then cp "$THUMBGATE_RELEASE_JSON" "$TMP/release.json"
    else fetch "https://api.github.com/repos/${REPO}/releases/tags/channel-portable" "$TMP/release.json" || die "could not read the release listing"; fi
    VERSION="$(node -e '
      const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const cmp = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
      let best = "";
      for (const a of r.assets || []) {
        const m = /^thumbgate-(\d+\.\d+\.\d+)\.tgz$/.exec(a.name || "");
        if (m && Date.now() - Date.parse(a.created_at) >= 864e5 && (!best || cmp(m[1], best) > 0)) best = m[1];
      }
      process.stdout.write(best);
    ' "$TMP/release.json")"
    [ -n "$VERSION" ] || die "no release is 24 hours old yet; use the default channel"
  fi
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

  # Inspect the entire member list and types before writing anything.
  archive="$TMP/$FILE"
  LC_ALL=C tar -tzf "$archive" > "$TMP/names" || die "Cannot list archive"
  LC_ALL=C tar -tvzf "$archive" > "$TMP/modes" || die "Cannot inspect archive types"
  if grep -Ev '^package/([A-Za-z0-9_.,@+() -]+/)*[A-Za-z0-9_.,@+() -]*$' "$TMP/names" >/dev/null ||
     grep -E '(^|/)\.{1,2}(/|$)' "$TMP/names" >/dev/null ||
     grep -Ev '^[-d]' "$TMP/modes" >/dev/null; then die "Unsafe archive member"; fi
  grep -qx 'package/scripts/portable-install.js' "$TMP/names" || die "Missing portable installer"
  if [ "${THUMBGATE_DRY_RUN:-}" = "1" ]; then
    say "dry run: verified thumbgate ${VERSION}, not installing"
    return 0
  fi
  tar -xzf "$archive" -C "$TMP" || die "Failed to extract archive"
  PREFIX="${THUMBGATE_PREFIX:-$HOME/.local}"
  node "$TMP/package/scripts/portable-install.js" "$VERSION" "$PREFIX" || die "Activation failed"
  say "Installed ThumbGate $VERSION. Add $PREFIX/bin to PATH and run thumbgate init."
}
main "$@"
