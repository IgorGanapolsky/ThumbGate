# First-run hook shim installs the verified release channel build

Linear: AGENT-3842 follow-up. Status: proposed.

## Problem

`thumbgate init` writes a hook shim at `~/.thumbgate/bin/thumbgate-hook` (`scripts/install-shim.js`). When no runtime is cached, the shim runs `npx --yes thumbgate@latest`. npm publishing is suspended, so `latest` is 1.93.0 while the GitHub release channel (`channel-github`, filled by `.github/workflows/publish-github-tarball.yml`) carries 1.99.2. A fresh `init` install therefore runs the old gates: the database-drop and `rd /s` denies added in 1.99.2 are missing, and because 1.93.0 has no channel updater (`scripts/channel-update.js`), it never self-heals. Measured on 2026-12-11: the shim path resolved npm 1.93.0; the same gate-check from the 1.99.2 tarball denied all five database drops.

## Plan

In the shim's no-cached-runtime branch, run a new `channel_install` function before the npx fallback. It: (1) stops if `THUMBGATE_UPDATE_CHANNEL=0`, if the base URL is not https (`THUMBGATE_CHANNEL_BASE_URL` overrides the default `https://github.com/IgorGanapolsky/ThumbGate/releases/download/channel-github`), or if `curl` or `npm` is missing; (2) downloads `latest.txt` ("X.Y.Z sha256"), the tarball and its `.sha256` file over HTTPS only (curl `--proto =https --proto-redir =https`); (3) requires the version to be `x.y.z`, the sha to be 64 hex, and the sha in `latest.txt`, the sha in the `.sha256` file and the sha of the downloaded bytes to be equal; (4) runs `npm install --prefix <stage>/rt <tarball>` in a stage directory next to the runtime dir; (5) moves the stage into `~/.thumbgate/runtime` unless another hook finished first; (6) execs the runtime binary. Every failure returns non-zero after removing the stage, and the shim falls through to the unchanged `npx --yes thumbgate@latest` path. Trust is the same as `public/install.sh` and `scripts/channel-update.js`: TLS to github.com plus a SHA-256 that must agree in two published files. That is an integrity check, not a signature; the tarball has no npm provenance.

## Alternatives

- Keep npx and wait for npm to unsuspend: rejected, every new install runs 1.93.0 meanwhile.
- Run `install.sh` from the shim: rejected, it does a global install and prints to stdout, which would corrupt hook output.
- Make `thumbgate init` fetch the runtime instead of the shim: rejected, the shim also runs when a project was wired by another route, and the slow path is where the stale version enters.
- Pin npx to the channel tarball URL: rejected, npx would skip the checksum step.

## Files

- `scripts/install-shim.js` (the shim text and its header comment)
- `tests/install-shim.test.js` (content checks, a curl-failure fallback test and a hash-mismatch test with stubbed curl and npm)
- `.changeset/shim-channel-first-run.md` (patch)

## Detailed Implementation Plan

1. Replace the shim's last three lines (mkdir, `exec npx`) with `channel_install`, then `if channel_install; then exec "$RUNTIME_BIN" "$@"; fi`, then the unchanged npx fallback. The fast path and its daily update branch are not touched.
2. Inside a function called from `if`, `set -e` is off, so every step ends in `|| { rm -rf "$STAGE"; return 1; }`.
3. The stage is created with `mktemp -d` beside the runtime directory so the final `mv` stays on one filesystem.
4. Tests: content checks (channel before npx, https only, opt-out, both hash comparisons), curl exit 22 gives the npx fallback, and a stubbed curl that serves a wrong hash never calls npm.
5. Real check on a clean HOME: install the shim, pipe a hook payload for a database drop; the runtime installed is 1.99.2 and the call denies. First call takes about 30 seconds (npm installs the dependencies), the same order as the npx path it replaces.

## Risks and limits

The first hook call is slow while the runtime installs, as before. If better-sqlite3 cannot build under an npm that skips install scripts, the install fails verification of the binary only at run time, not here; `public/install.sh` has a rebuild step that the shim does not copy, so such machines fall back to npx. Two hooks racing on first run may both download; the second keeps the first runtime. The channel is a single repo release, so its availability and the checksum are the trust anchor. Not covered: the plugin route and `install.sh` (tested separately).

## Verification

`node --test tests/install-shim.test.js` passes 9 of 9. A clean-HOME run through the shim installed 1.99.2 and denied `psql -c "DROP DATABASE prod"`.
