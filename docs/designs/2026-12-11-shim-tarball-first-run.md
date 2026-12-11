# First-run hook shim installs the verified release channel build

Linear: AGENT-3842 follow-up. Status: proposed (revision 2, after a NO-GO from the first adversarial review).

Terms. A hook is a command an AI coding agent runs before each tool call (Claude Code PreToolUse); it receives a JSON payload on stdin and must keep stdout clean for the agent. The shim is the shell script `~/.thumbgate/bin/thumbgate-hook` that `thumbgate init` writes and every hook calls. The runtime is the installed ThumbGate package in `~/.thumbgate/runtime` that the shim execs. The channel is the `channel-github` GitHub release tag of `IgorGanapolsky/ThumbGate`, filled by `.github/workflows/publish-github-tarball.yml` (design: `docs/designs/2026-12-10-github-tarball-channel.md`) with `latest.txt` ("X.Y.Z <sha256>"), `thumbgate-X.Y.Z.tgz` and `thumbgate-X.Y.Z.tgz.sha256` (the bare hash, first field). A gate is a rule that denies or warns on a tool call.

## Problem

When no runtime is cached, the shim runs `npx --yes thumbgate@latest`. npm publishing is suspended, so `latest` is 1.93.0 while the channel carries 1.99.2. A fresh `thumbgate init` install therefore runs the old gates: the 1.99.2 denies for `DROP DATABASE`, `DROP SCHEMA` (psql, mysql, bare) and `rd /s` on a drive root or home are missing. A 1.93.0 runtime has no channel updater (`scripts/channel-update.js`), so it never self-heals. Measured on 2026-12-11 with a clean HOME: the shim path resolved 1.93.0 (before this change), and the same gate-check from the 1.99.2 tarball denied all five database drops.

## Goals and non-goals

Goals: a first-run install gets the newest channel build; every failure leaves the user no worse than today (npx); nothing already installed is ever replaced or deleted by the new path. Non-goals: a publisher signature (there is none to check), changing the fast path or its daily update branch, supporting Windows without bash, replacing `public/install.sh`.

## Plan

In the shim's no-cached-runtime branch, run `channel_install` before the npx fallback. Steps:
1. Stop (go to npx) if `THUMBGATE_UPDATE_CHANNEL=0` (the documented opt-out, default on), if `curl`, `npm` or `node` is missing, or if a failure stamp `~/.thumbgate/channel-fail` is younger than 60 minutes (so a failing channel is not retried on every tool call).
2. Refuse to touch an existing runtime: a symlink, a non-empty directory (a source checkout, an enterprise pin, a half-written npm install) or any non-empty `RUNTIME_DIR` sends the shim to npx. An empty directory is removed so it can be replaced.
3. Take a lock with `mkdir ~/.thumbgate/channel-install.lock` (atomic). A hook that does not get it goes straight to npx; there is no waiting. A trap releases the lock and removes the stage on exit or signal, and stale `shim-stage.*` directories older than an hour are swept.
4. In a stage directory next to the runtime dir, download `latest.txt`, the tarball and the `.sha256` file from the address hard-coded in the shim, HTTPS only (`--proto =https --proto-redir =https --tlsv1.2`, 80 MB cap, stdin closed so the hook payload is never read by a child). The address is not read from the environment (see Trust).
5. Require: version `x.y.z` (pre-release suffixes are rejected), a 64-hex pointer hash, version not older than the package that wrote the shim (a floor, so a rolled-back `latest.txt` cannot install an older build), and the hash in `latest.txt`, the hash in the `.sha256` file and the hash of the downloaded bytes all equal.
6. `npm install --prefix <stage>/rt <tarball>` (4 minute timeout when `timeout` exists), then check that better-sqlite3 loads, trying `prebuild-install` and `npm rebuild` once if it does not (as `public/install.sh` does). If it still does not load, nothing is moved into place.
7. `mv <stage>/rt` onto the absent or empty runtime dir, then exec the runtime. Any step that fails returns non-zero, the stage and lock are removed, the failure stamp is written, a one-line stderr notice says the npm build may be older, and the shim runs the unchanged `npx --yes thumbgate@latest`.

Every command in the function is followed by an explicit `|| return 1` because bash ignores `set -e` inside a function called from `if`.

## Trust and threat model

Same anchors as `public/install.sh` and `scripts/channel-update.js`: TLS to github.com and a SHA-256 that must agree in two published files. That is an integrity check against corruption and a wrong file, not a signature: whoever can write the `channel-github` release can replace the pointer, hash and tarball together, and npm resolves ThumbGate's own dependencies at their declared ranges and may run their install scripts (better-sqlite3). Differences from `install.sh`, which the first review pointed out: the shim runs silently from a hook with the agent's ambient environment, so the download address is fixed in the shim and no environment variable (including one set by a cloned repository's project settings) can redirect it; and it never overwrites an existing runtime. The npm fallback, which an attacker who can block github.com can force, is the status quo and now prints a stderr notice.

## Alternatives

- Wait for npm to unsuspend: rejected, every new install runs 1.93.0 meanwhile.
- Run `install.sh` from the shim: rejected, it does a global install and prints to stdout, which would corrupt hook output.
- Have `thumbgate init` fetch the runtime: rejected, the shim also runs when a project was wired by another route, and the slow path is where the stale version enters.
- Pin npx to the tarball URL: rejected, npx has no integrity hook for a URL.
- Verify a publisher signature or `gh attestation` instead of two same-origin hashes: better, but the release workflow does not sign today and a new key needs its own design; recorded as follow-up.
- Run npx on the first call and install the channel build in the background: avoids the 30 second first call, but leaves the first call on old gates; rejected for a safety gate.

## Files

- `scripts/install-shim.js` (shim text, the version floor, header comments)
- `tests/install-shim.test.js` (stubbed curl, npm and npx tests for every refusal path)
- `.changeset/shim-channel-first-run.md` (patch)

## Detailed Implementation Plan

1. Emit the constants (channel address, floor = the writing package's version, failure stamp, lock) and the functions `channel_cleanup`, `channel_fetch`, `channel_sha`, `channel_native_ok`, `channel_install`, `channel_fetch_and_install` ahead of the final exec lines in `shimContent()`.
2. The fast path (cached runtime executable) is unchanged. Its daily update runs `runtime-auto-update.js --check-latest`, which a 1.99.2 runtime has (verified by grep on an installed runtime) and which uses the channel as a second source; the opt-in `THUMBGATE_SHIM_AUTO_UPDATE=1` branch still runs `npm install thumbgate@latest` and would replace a channel runtime with npm's build while npm is stale: unchanged here, flagged as an accepted trade-off.
3. Tests with `curl`, `npm` and `npx` stubbed on PATH: address fixed and no env override; unreachable channel gives the npx fallback, stderr notice, failure stamp and no lock left; hash mismatch and pointer/file disagreement never call npm; a version below the floor is refused; an existing runtime dir is untouched; a symlinked runtime is untouched; a held lock goes to npx; a package whose better-sqlite3 does not load is not installed.
4. Real check on a clean HOME with the real channel: the shim installed 1.99.2, the call denied `mysql -e "DROP SCHEMA app"`, and no stage, lock or stamp was left behind.

## Risks and limits

The first hook call takes about 30 seconds (measured 33 s wall time for the first run, mostly `npm install`), the same order as the npx path it replaces; an agent hook timeout shorter than that kills the install, the trap cleans up, and the next call retries after the stamp expires. Hooks racing on first run: one wins the lock, the rest run npx. The success path through npm is covered by the real clean-HOME run, not by a unit test, because a stub package has no native module. Rollout and rollback: ships in the next release tag; rollback is `THUMBGATE_UPDATE_CHANNEL=0` per user, or a patch release that restores the old slow path; there is no remote kill switch. Cost: one release-asset download (about 4 MB) per new install from GitHub.

## Accepted trade-offs

- No publisher signature (above), recorded as a follow-up.
- `THUMBGATE_SHIM_AUTO_UPDATE=1` can still replace a channel runtime with npm's older build; it is opt-in and off by default.
- The npm fallback still runs 1.93.0 when the channel is unavailable, with a stderr notice.

## Verification

`node --test tests/install-shim.test.js` passes 15 of 15 (6 existing, 9 new). Clean-HOME run on 2026-12-11 against the real channel: runtime 1.99.2, `mysql -e "DROP SCHEMA app"` denied by `db-drop-database-or-schema`.
