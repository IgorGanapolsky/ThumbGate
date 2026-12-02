---
"thumbgate": minor
---

Two false blocks from field use are fixed. The commit secret scan no longer waits on git's file-system monitor or `index.lock` (it runs with `core.fsmonitor=false` and `GIT_OPTIONAL_LOCKS=0`), caps all its git calls together at 20 s on top of 10 s each (`THUMBGATE_COMMIT_SCAN_MS`, at most 50 s), so it cannot outlast the hook time-out, and when it cannot finish the refusal says so and names every cause (error code, time, git subcommand, whether the folder exists) with advice that fits (literal path, smaller commit or retry), instead of telling the agent to remove a secret (#5622). A scan that did not finish still refuses the commit, and a lone commit into a `~user`, glob or brace folder is now scanned instead of skipped. `self-protect-kill` no longer runs past `;`, `&&` or `|` into a later command that only mentions `~/.thumbgate`; kills of ThumbGate through `$(...)`, backticks, quotes, a backslash-escaped `|` or a line continuation are still caught.
