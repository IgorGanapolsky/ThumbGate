# First-run hook shim installs the verified release channel build

Linear: AGENT-3842 follow-up. Status: proposed (revision 3, after two NO-GO adversarial rounds).

Terms. A hook is a command an AI coding agent runs before each tool call (Claude Code PreToolUse); it receives a JSON payload on stdin and must keep stdout clean for the agent. The shim is the shell script `~/.thumbgate/bin/thumbgate-hook` that `thumbgate init` writes and every hook calls. The runtime is the installed ThumbGate package in `~/.thumbgate/runtime` that the shim execs. The channel is the `channel-github` GitHub release tag of `IgorGanapolsky/ThumbGate`, filled by `.github/workflows/publish-github-tarball.yml` (design: `docs/designs/2026-12-10-github-tarball-channel.md`) with `latest.txt` ("X.Y.Z <sha256>"), `thumbgate-X.Y.Z.tgz` and `thumbgate-X.Y.Z.tgz.sha256` (the bare hash, first field). A gate is a rule that denies or warns on a tool call.

## Problem

When no runtime is cached, the shim runs `npx --yes thumbgate@latest`. npm publishing is suspended, so `latest` is 1.93.0 while the channel carries 1.99.2. A fresh `thumbgate init` install therefore runs the old gates: the 1.99.2 denies for `DROP DATABASE`, `DROP SCHEMA` (psql, mysql, bare) and `rd /s` on a drive root or home are missing. A 1.93.0 runtime has no channel updater (`scripts/channel-update.js`), so it never self-heals. Measured on 2026-12-11 with a clean HOME: the shim path resolved 1.93.0 (before this change), and the same gate-check from the 1.99.2 tarball denied all five database drops.

## Goals and non-goals

Goals: a first-run install gets the newest channel build; a failure falls back to the npx path (a slow network can make the failing attempt take minutes first, with the 60 minute pause stamp limiting how often); nothing already installed is ever replaced or deleted by the new path. Non-goals: a publisher signature (there is none to check), changing the fast path or its daily update branch, supporting Windows without bash, replacing `public/install.sh`.

## Plan

In the shim's no-cached-runtime branch, run `channel_install` before the npx fallback. Steps:
1. Stop (go to npx) if `THUMBGATE_UPDATE_CHANNEL=0` (the documented opt-out, default on), if `curl`, `npm` or `node` is missing, or if a failure stamp `~/.thumbgate/channel-fail` is younger than 60 minutes (so a failing channel is not retried on every tool call).
2. Take a lock with `mkdir ~/.thumbgate/channel-install.lock` (atomic). Only the hook that took it may release it (a flag, so a loser never deletes the winner's lock). A lock older than 10 minutes (a killed installer) is removed first. A hook that sees the lock held (also when the pause stamp is fresh, because the stamp doubles as the installer's attempt marker) waits up to 45 seconds (override `THUMBGATE_SHIM_WAIT_SECS`) for the runtime to appear and then runs it; if the lock disappears without a runtime, or the wait ends, it runs npx. Traps release the lock and remove the stage on exit, INT (exit 130) and TERM (exit 143); stale `shim-stage.*` directories older than an hour are swept.
3. Under the lock, refuse to touch an existing runtime: a symlink or any non-empty directory (a source checkout, an enterprise pin, a half-written npm install) sends the shim to npx. An empty directory is removed. The final move is a rename onto an absent path, checked again just before the move; the shim no longer creates the runtime directory itself, so no loser can make the winner's rename land inside it.
4. In a stage directory next to the runtime dir, download `latest.txt`, the tarball and the `.sha256` file from the address hard-coded in the shim, HTTPS only (`--proto =https --proto-redir =https --tlsv1.2`, 80 MB cap, stdin closed so the hook payload is never read by a child). The address is not read from the environment (see Trust).
5. Require: version `x.y.z` (digits and literal dots only, matched with `[.]` because the shim text passes through a JS template literal that drops `\.`; pre-release suffixes are rejected), a 64-hex pointer hash, version not older than the package that wrote the shim (a floor, so a rolled-back `latest.txt` cannot install an older build), and the hash in `latest.txt`, the hash in the `.sha256` file and the hash of the downloaded bytes all equal.
6. `npm install --prefix <stage>/rt <tarball>` (4 minute timeout when `timeout` exists), then check that better-sqlite3 loads, trying `prebuild-install` and `npm rebuild` once if it does not (as `public/install.sh` does). If it still does not load, nothing is moved into place.
7. `mv <stage>/rt` onto the absent or empty runtime dir, then exec the runtime. Any step that fails returns non-zero, the stage and lock are removed, the failure stamp is written, a one-line stderr notice (not printed when the opt-out is set) says the npm build may be older. The pause stamp is written when the attempt starts and removed on success, so a failure or a killed hook leaves it in place, and the shim runs the unchanged `npx --yes thumbgate@latest`.

Steps that must succeed are followed by an explicit `|| return 1` because bash ignores `set -e` inside a function called from `if`; the few `|| true` ones (stage sweep, stamp writes) are deliberate.

## Trust and threat model

Same anchors as `public/install.sh` and `scripts/channel-update.js`: TLS to github.com and a SHA-256 that must agree in two published files. That is an integrity check against corruption and a wrong file, not a signature: whoever can write the `channel-github` release can replace the pointer, hash and tarball together, and npm resolves ThumbGate's own dependencies at their declared ranges and may run their install scripts (better-sqlite3). Differences from `install.sh`, which the first review pointed out: the shim runs silently from a hook with the agent's ambient environment, so the host in the download URL is fixed in the shim and no environment variable (including one set by a cloned repository's project settings) can change it (curl and npm still honour proxy, CA-bundle and registry variables, which an attacker with settings control could use to intercept both hashes; a project that can set environment for hooks can already register its own hooks, so this is accepted); and it never overwrites an existing runtime. The npm fallback, which an attacker who can block github.com can force, is the status quo and now prints a stderr notice.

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
- `.changeset/shim-channel-first-run.md` (patch bump of `thumbgate`, one paragraph saying the hook shim's first-run runtime now comes from the verified release channel, with the opt-out)

## Detailed Implementation Plan

1. Emit the constants (channel address, floor = the writing package's version, failure stamp, lock) and the functions `channel_cleanup`, `channel_fetch`, `channel_sha`, `channel_native_ok`, `channel_install`, `channel_fetch_and_install` ahead of the final exec lines in `shimContent()`.
2. The fast path (cached runtime executable) is unchanged. Its daily update runs `runtime-auto-update.js --check-latest`, which a 1.99.2 runtime has (verified by grep on an installed runtime) and which uses the channel as a second source; the opt-in `THUMBGATE_SHIM_AUTO_UPDATE=1` branch still runs `npm install thumbgate@latest` and would replace a channel runtime with npm's build while npm is stale: unchanged here, flagged as an accepted trade-off.
3. Tests with `curl`, `npm` and `npx` stubbed on PATH (the npm stub builds a package whose better-sqlite3 loads, so the success path runs for real): a verified build is installed and run with no stray `rt` directory, lock or stage; two hooks started together install once (one npm call) and both run the channel build; a loser never deletes the holder's lock and creates no runtime directory; an expired lock is reclaimed; address fixed and no env override; a bad version (including `1x99y2`) gives the npx fallback, stderr notice, failure stamp, no lock left, and the next call skips the channel; a hook that starts a second after the installer waits for it instead of running npx; hash mismatch and pointer/file disagreement never call npm; a version below the floor is refused; an existing runtime dir is untouched; a symlinked runtime is untouched; a held lock goes to npx; a package whose better-sqlite3 does not load is not installed.
4. Real check on a clean HOME with the real channel: the shim installed 1.99.2, the call denied `mysql -e "DROP SCHEMA app"`, and no stage, lock or stamp was left behind.

## Risks and limits

The first hook call takes about 30 seconds (measured 33 s wall time for the first run, mostly `npm install`), the same order as the npx path it replaces; an agent hook timeout shorter than that kills the install, the trap cleans up (bash runs it when the foreground npm child returns), and because the pause stamp is written before the attempt and cleared on success the next calls run npx, which caches, instead of repeating the install. A SIGKILL skips the trap, so the lock survives up to 10 minutes and hooks wait up to 45 seconds before running npx. Hooks racing on first run: one wins the lock and the rest wait up to 45 seconds and run the same build; a loser that times out runs npx (older gates) with the stderr notice, and so does every hook during the 60 minute pause after a failure. On macOS there is no `timeout`, so `npm install` is unbounded there and the 10 minute lock expiry is the backstop. Rollout and rollback: ships in the next release tag; rollback is `THUMBGATE_UPDATE_CHANNEL=0` per user, or a patch release that restores the old slow path; there is no remote kill switch. Cost: one release-asset download (about 4 MB) per new install from GitHub.

## Accepted trade-offs

- The channel build is trusted on the strength of GitHub release write access (see Trust); the trust change from npm provenance to a same-origin hash is deliberate and is the owner's to accept at merge. The `prebuild-install` fallback downloads a native binary from its own host with no hash check, as `public/install.sh` already does. The package's own postinstall runs under `npm install` as it does for npx.
- The version floor is the writing package's version with any pre-release suffix removed and goes stale-low if `init` is not re-run; a rolled-back `latest.txt` can pin any version at or above it. A persisted highest-seen floor is a follow-up.
- The stale-lock reclaim is check-then-act and the lock has no owner token, only a per-process flag: on macOS, where `npm install` has no timeout, a live installer older than 10 minutes can lose its lock to a second installer; the loser of the final rename fails safe and a runtime that is already in place is adopted. Accepted.
- Untested paths: the INT and TERM traps, the stale-stage sweep, the opt-out silencing the notice, missing curl, npm or node, the prebuild-install and rebuild retry, the 4 minute timeout branch, and the late-arrival adoption of a runtime that appears just before the lock is taken. Accepted as known gaps.
- A cloned repository's project settings can set `THUMBGATE_UPDATE_CHANNEL=0` and force the npm path; that only reduces to today's behaviour.

- No publisher signature (above), recorded as a follow-up.
- `THUMBGATE_SHIM_AUTO_UPDATE=1` can still replace a channel runtime with npm's older build; it is opt-in and off by default.
- The npm fallback still runs 1.93.0 when the channel is unavailable, with a stderr notice.

## Verification

`node --test tests/install-shim.test.js` passes 20 of 20 (6 existing, 14 new). Clean-HOME run on 2026-12-11 against the real channel: runtime 1.99.2, `mysql -e "DROP SCHEMA app"` denied by `db-drop-database-or-schema`.

<!-- design-review
verdict: GO
doc_sha256: 71dfc808d554110bcd972cc557265da146efa4e9871031b4b9051f9ead570cdf
author_run: session_01XTbxEYgRRLgQtyoP1iVg8h
stamped_at: 2026-12-11T20:15:00Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-11-shim-tarball-first-run/comprehension.md
report_sha256 comprehension: b83fcc9272cd93a5983fa4569774295438f34edfbcffeaa487ed31078e956c94
review adversarial: docs/designs/reviews/2026-12-11-shim-tarball-first-run/adversarial.md
report_sha256 adversarial: 0b8296d271b8080ced71436507142975ca9c3a7cd230a3867178589081654778
review readiness: docs/designs/reviews/2026-12-11-shim-tarball-first-run/readiness.md
report_sha256 readiness: 4091952e25ee8973fa2aa694eaa611d6c18d97ba89642aae884a3413eab201fe
-->
