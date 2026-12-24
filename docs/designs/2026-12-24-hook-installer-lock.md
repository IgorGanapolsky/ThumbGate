# The hook's first install takes a lock that works on every system

Status: proposed.

Terms. A hook is a command that an AI coding agent runs before each tool call. The shim is the bash script `~/.thumbgate/bin/thumbgate-hook` that every ThumbGate hook calls; `scripts/install-shim.js` holds its text and `thumbgate init` writes it. The runtime is the ThumbGate package in `~/.thumbgate/runtime` that the shim runs. When there is no runtime yet, the shim downloads and installs one. That step was designed in `docs/designs/2026-12-11-shim-tarball-first-run.md`; this document changes only its lock.

## Problem

An agent can start several hooks at once. The shim lets one install and has the others wait, using `mkdir ~/.thumbgate/channel-install.lock` as the lock. That relies on `mkdir` failing when the folder already exists. Ubuntu 26.04 ships `mkdir` from uutils coreutils 0.10.0, which can report success to two callers that create the same folder at the same moment.

Measured on GitHub's Ubuntu 26.04.1 runner on December 24, 2026:

| Check | Result |
| --- | --- |
| Two callers of the system's `mkdir`, 3,000 tries | both succeeded in 802 |
| Two callers of GNU `mkdir` on the same machine, 3,000 tries | both succeeded in 0 |
| Two hooks started together with today's shim, 400 tries | both installed in 1; that try left a second copy at `~/.thumbgate/runtime/rt` |

In all 400 tries both hooks still ran the runtime, so protection was not lost. The cost is a second download, a leftover copy on disk, and a test that fails at random on CI.

## Goals and non-goals

Goals: exactly one installer at a time on Linux, macOS and WSL; a lock left by a killed hook still expires after 10 minutes; a lock folder left by an older shim is still respected and still expires.

Non-goals: changing the download address, the hash checks, the wait (45 seconds), the pause after a failed attempt (60 minutes) or the fast path; removing a leftover `runtime/rt`; detecting a dead lock holder sooner than 10 minutes; making `mkdir` locks elsewhere in the repository safe. The other two (`scripts/contact-guard.js`, `scripts/outreach-ledger.js`) call Node's `fs.mkdirSync`, which asks the kernel directly and does not use the `mkdir` program.

## Plan

The lock becomes an empty file at the same path, created by bash itself:

```bash
channel_take() { ( set -C; : > "$1" ) 2>/dev/null; }
```

`set -C` (noclobber) makes bash refuse to overwrite an existing file. When the file does not exist, bash opens it with `O_CREAT | O_EXCL`, and the kernel lets one caller succeed. No program from coreutils is involved in taking the lock. The subshell keeps `set -C` from affecting the rest of the script.

- **Taking the lock.** `channel_take "$CHANNEL_LOCK"` replaces `mkdir "$CHANNEL_LOCK"`. A caller that fails waits for the runtime, as today.
- **Releasing it.** The hook that took the lock removes it with `rm -f` instead of `rmdir`, in the same cleanup function and traps.
- **A hook that dies while holding it.** As today, a later hook removes a lock older than 10 minutes. The age check and the removal run under a second lock, `channel-install.lock.reap`, so that two hooks cannot both decide that the lock is old while one of them has already replaced it. That second lock used `mkdir` too and now uses `channel_take`. It expires after 10 minutes as well.
- **Older shims.** They leave a folder at the same path. `: > folder` fails, so a fresh folder counts as held. The expiry handles both kinds: `rmdir` for a folder, `rm -f` for anything else.

```bash
channel_expire() {
  find "$1" -maxdepth 0 -mmin +10 \( -type d -exec rmdir {} + -o -exec rm -f {} + \) 2>/dev/null || true
}
```

- **Checks for "is it held".** Two `[ -d "$CHANNEL_LOCK" ]` tests become `[ -e "$CHANNEL_LOCK" ]`.

## Alternatives

- Keep `mkdir` and create an owner file inside the folder: also works, but it is the same noclobber step plus a folder, with more states to clean up.
- `ln` of a unique file to the lock path: atomic in the kernel, but it relies on another coreutils program behaving, which is the mistake being fixed.
- `flock`: not on macOS.
- Take the lock in `node`: works everywhere, but adds a process start of about 40 ms and a second language to the lock.
- Call GNU `mkdir` by name (`gnumkdir`) when present: only covers Ubuntu, and only while that package is installed.
- Wait for the uutils fix: machines keep the current version until they update, and the shim cannot tell.

## Files

- `scripts/install-shim.js`: the shim text above.
- `tests/install-shim.test.js`: a test with a stub `mkdir` that reports success when the folder already exists, which fails on today's code with two installs; the four lock tests run once with a file and once with an older hook's folder.
- `.changeset/hook-installer-lock.md`: patch note.

## Detailed Implementation Plan

1. In `shimContent()`, after `CHANNEL_LOCKED=0`, add `channel_take` and `channel_expire`. The text sits in a JavaScript template literal, so the parentheses for `find` are written `\\(` and `\\)`.
2. In `channel_cleanup`, `channel_wait_for_runtime` and `channel_install`, make the replacements listed in the plan. Nothing else in these functions changes.
3. Tests: `node --test tests/install-shim.test.js`.
4. Proof on real systems, with the shim run from a scratch branch: Ubuntu 26.04 and macOS with `/bin/bash` 3.2, 3,000 tries of the lock with two callers, and 300 rounds of six hooks started together. WSL runs a Linux bash and a Linux kernel or its equivalent and is not tested separately.

## Risks and limits

- A hook that is still installing after 10 minutes can lose its lock to another hook, and then removes the other hook's lock when it finishes. Today's code has the same limit. The steps have their own time limits on Linux; on macOS `npm install` has none.
- On a home folder that is on a network drive, `O_EXCL` depends on the drive's support. NFS has supported it since version 3. `mkdir` has the same kind of dependency.
- Existing machines get the new shim when `thumbgate init` writes it again. They already have a runtime, so the lock no longer matters to them.
- Rollback: revert the change. A shim with the old code treats a leftover lock file as "held or gone" by `[ -d ]`, does not see it, and its `mkdir` fails on it, so it would wait briefly and stop with the install hint until the file is removed. This needs a hook killed in the middle of its first install, followed by a downgrade.
