# The hook's first install takes a lock that works on every system

Status: proposed.

Terms. ThumbGate checks what an AI coding agent is about to do and blocks or warns about risky steps. A hook is the command that the agent runs before each tool call to ask for that check. The shim is the bash script `~/.thumbgate/bin/thumbgate-hook` that every ThumbGate hook calls; `scripts/install-shim.js` holds its text and `thumbgate init` writes it. The runtime is the ThumbGate package in `~/.thumbgate/runtime` that the shim runs. When there is no runtime yet, the shim downloads one from the project's GitHub release (the "channel" in the script's names) and installs it. That step was designed in `docs/designs/2026-12-11-shim-tarball-first-run.md`; this document changes only its lock, and replaces that document's sentence that the `mkdir` lock is atomic. The older document carries a review stamp, so it is not edited.

## Problem

An agent can start several hooks at once. The shim lets one install and has the others wait, using `mkdir ~/.thumbgate/channel-install.lock` as the lock. That relies on `mkdir` failing when the folder already exists. Ubuntu 26.04 ships `mkdir` from uutils coreutils 0.10.0, which can report success to two callers that create the same folder at the same moment.

Measured on GitHub's Ubuntu 26.04.1 runners on December 24, 2026 (workflow runs 51644511368 and 51646549564):

| Check | Result |
| --- | --- |
| Two callers of the system's `mkdir`, 3,000 tries | both succeeded in 802 |
| Two callers of GNU `mkdir` on the same machine, 3,000 tries | both succeeded in 0 |
| Two hooks started together with today's shim, 400 rounds | more than one install in 1 |
| Six hooks started together with today's shim, 300 rounds | more than one install in 11 |

In every round all hooks still ran the runtime, so checks were not skipped. The cost is a second download, a test that fails at random on CI, and often a leftover copy at `~/.thumbgate/runtime/rt` (10 of those 12 rounds): the second installer checks that no runtime exists, the first one moves its runtime into place, and the second `mv` then lands inside it.

## Goals and non-goals

Goals: on Linux, macOS and WSL, hooks that start together never both take the lock; a lock left by a killed hook expires after 10 minutes, as today; going back to an older version of ThumbGate cannot leave hooks blocked by a new lock.

Non-goals: native Windows without bash, where the shim does not run; an install that takes longer than 10 minutes (see Risks); the download address, the hash checks, the wait (45 seconds), the pause after a failed attempt (60 minutes) and the path used when a runtime already exists; removing a leftover `runtime/rt`; noticing a dead lock holder sooner than 10 minutes. Other scripts in the repository that lock with Node's `fs.mkdirSync` are not affected, because Node asks the kernel directly and does not run the `mkdir` program.

## Plan

The lock becomes an empty file, `~/.thumbgate/channel-install.lockfile`, created by bash itself:

```bash
channel_take() { ( set -C; : > "$1" ) 2>/dev/null; }
```

`set -C` (noclobber) makes bash refuse to overwrite an existing regular file. When the file does not exist, bash opens it with `O_CREAT | O_EXCL`, and the kernel lets one caller succeed. Taking the lock runs no other program. The subshell keeps `set -C` from affecting the rest of the script.

- **Taking the lock** (`channel_install`). `channel_take "$CHANNEL_LOCK"` replaces `mkdir "$CHANNEL_LOCK"`. A hook that does not get it waits up to 45 seconds for the runtime and then runs it. If the lock goes away without a runtime, or the wait ends, the hook stops with a hint on how to install ThumbGate, and a check of a tool call blocks that call. All of this is as today. An error, such as a folder that cannot be written to, also counts as "not taken", as it did with `mkdir`; the script creates the parent folder just before.
- **Releasing it** (`channel_cleanup`, also run by the exit traps). The hook that took the lock removes it with `rm -f` instead of `rmdir`.
- **A hook that dies while holding it.** As today, a later hook removes a lock older than 10 minutes. The age check and the removal run under a second lock, `channel-install.lockfile.reap`, held for a moment, so that one hook does not remove a lock that another has just replaced. It used `mkdir` too and now uses `channel_take`. If a hook is killed while it holds this second lock, the next hook removes it by age before it tries to take it. That removal has no third lock around it, so it is done in one step:

```bash
channel_expire() { ( cd "$(dirname "$1")" && find "$(basename "$1")" -maxdepth 0 -mmin +10 -delete ) 2>/dev/null || true; }
```

`find` checks the age and deletes in one process. Today's `-exec rmdir {} +` starts a second program in between, which leaves more time for another hook to retake the lock. The `cd` is needed because BSD `find` refuses to delete names that contain a slash.

- **A new name.** An older shim tests `[ -d channel-install.lock ]` and expires only folders. With the old name, a file left by a killed new hook would block an older shim's `mkdir` for good after a downgrade. With a new name the two never see each other. A folder left by an older hook is ignored and does not delay the install.
- **Checks for "is it held"** (`channel_wait_for_runtime` and `channel_install`). `[ -d "$CHANNEL_LOCK" ]` becomes `[ -e "$CHANNEL_LOCK" ]`.

## Alternatives

- Keep `mkdir` and create an owner file inside the folder: it is the same noclobber step plus a folder, with more states to clean up.
- `ln` of a unique file to the lock path: atomic in the kernel, but it relies on another coreutils program behaving, which is the mistake being fixed.
- `flock`: not on macOS.
- Take the lock in `node`: works everywhere, but puts a second language into a lock that bash's traps release.
- Call GNU `mkdir` by name (`gnumkdir`) when present: covers only Ubuntu, and only while that package is installed.
- Wait for the uutils fix: machines keep the current version until they update, and the shim cannot tell.
- Keep the old lock name: see "A new name".

## Files

- `scripts/install-shim.js`: the shim text above.
- `tests/install-shim.test.js`: a test with a stub `mkdir` that reports success when the folder already exists, which fails on today's code with two installs; a test that an older hook's lock folder does not hold up the install; the existing tests of a held lock, a held second lock, two expired locks and an expired lock during the pause now create files.
- `.changeset/hook-installer-lock.md`: patch note.

## Detailed Implementation Plan

1. In `shimContent()`, change the last part of `escapedLock` to `channel-install.lockfile`. After `CHANNEL_LOCKED=0`, add `channel_take` and `channel_expire`.
2. In `channel_cleanup`, `channel_wait_for_runtime` and `channel_install`, make the replacements listed in the plan. Nothing else in these functions changes.
3. Tests: `node --test tests/install-shim.test.js` passes. On the code before this change, the stub `mkdir` test fails with `2 !== 1`.
4. Proof on real systems, from a scratch branch: Ubuntu 26.04 with its uutils `mkdir`, and macOS with `/bin/bash` 3.2. Pass means: 3,000 tries of `channel_take` with two callers have exactly one winner each; 400 rounds of six hooks started together have one install each, every hook runs the runtime, and no `runtime/rt`, lock or stage folder is left; the unit tests pass. Today's shim, under the same load, fails about 1 round in 27. An earlier version of this fix (the old lock name, and `rm` for the expiry) already gave 0 failures in 3,000 tries and in 300 rounds on both systems.

## Risks and limits

- An install that takes more than 10 minutes loses its lock to the next hook, and then removes that hook's lock when it finishes. Today's code has the same limit. It needs a very slow network: `curl` may retry each of three downloads for up to about 6 minutes, `npm install` stops after 4 minutes on Linux and has no limit on macOS, and the repair of the native module has none anywhere. The result is a second install, as in the table above.
- Removing an expired second lock still has a gap inside `find` between the age check and the deletion. It takes a hook killed in the moment it held that lock, and two later hooks inside that gap. The result is again a second install.
- WSL is not tested. WSL 2 runs a Linux kernel; WSL 1 translates the calls.
- On a home folder on a network drive, `O_EXCL` depends on the drive's support, as `mkdir` does. NFS has it since version 3.
- noclobber does not protect a lock path that someone has replaced with a device or a pipe. That takes a deliberate change in the person's own folder.
- Existing machines get the new shim when `thumbgate init` writes it again. They already have a runtime, so the lock no longer matters to them.
- Rollback: revert the change. A leftover lock file is then ignored by the older shim.

## Accepted trade-offs

- An owner mark in the lock, checked before release, or a lock refreshed during the install would cover installs longer than 10 minutes. Both add steps to a script that runs unattended on every machine, for a case that has the same harmless result and has not been reported. Left out.
