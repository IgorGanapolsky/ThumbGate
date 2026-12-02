# Concepts brief: two false blocks from the 2 Dec 2026 field report

Written by the Elephant without a live partner (autonomous run); assumptions are stated.

## What was reported

1. Issue #5622. The commit gate (`scripts/staged-secret-gate.js`, called from the `secret-exfiltration` guard) refused a clean commit as "Commit scan incomplete" when the git worktree lived under macOS `/private/tmp`. The same commit from a worktree inside the repository passed.
2. PR #5626 (`thumbgate prove-blocks`) showed `self-protect-kill` (`config/gates/default.json`) firing on `pkill -f <some app>; sleep 1; nohup bash "$HOME/.thumbgate/..."`: the pattern `kill\s+.*thumbgate` lets `.*` cross `;` into a later command.

## What we know and assume

- The incomplete verdict comes only from `git()` returning `incomplete: true`, which today means any spawn error or signal, plus the untracked-file and 16 MB file limits.
- We could not reproduce #5622 on Linux with a symlinked `/private/tmp`. Assumed causes on macOS: (a) git cannot start in the folder the hook was given (spawn error ENOENT/EACCES before git runs), and (b) the first scan of a fresh worktree waits on git's file-system monitor daemon or untracked cache and passes the 10 s limit. Both were being reported as "too large or slow".
- A real limit (time out, over 16 MB, killed) must still refuse, because a scan that did not finish cannot say the commit is clean.
- `kill $(pgrep x | grep thumbgate)` and backtick forms must still be caught: the separator inside a subshell belongs to the same kill.

## Agreed direction

- Commit gate: tell "git could not start here" apart from "the scan ran out of room". Retry once with `git -C <real path>`; if git still cannot start, do not call it incomplete (the commit itself would fail the same way). Turn off fsmonitor and untracked cache for the scan's own read-only git calls, raise the limit to 30 s, and put the cause in the refusal text.
- self-protect-kill: the kill's arguments stop at `; & | newline`, but a whole `$(...)` or backtick group is one argument, and a target inside such a group still matches.
