---
"thumbgate": minor
---

Two false blocks from field use are fixed. A clean commit from a git worktree under macOS `/private/tmp` no longer reads as "scan incomplete": git that cannot start in a folder is retried from its real path, the commit scan turns off git's file-system monitor and untracked cache for its own read-only calls and allows 30 s, and a scan that really did not finish now says why (#5622). `self-protect-kill` no longer runs past `;`, `&&` or `|` into a later command that only mentions `~/.thumbgate`; `kill $(pgrep x | grep thumbgate)` and backtick forms are still caught.
