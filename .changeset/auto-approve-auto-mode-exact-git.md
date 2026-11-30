---
"thumbgate": patch
---

Auto-approve in Claude Code auto mode: a ThumbGate "allow" also skips the auto-mode classifier (tested on Claude Code 2.1.332), so a 👍 on `git checkout -b feature` was letting `git checkout -- .` run past a classifier that would have stopped it. git commands that can discard work (`checkout`, `restore`, `reset`, `stash`, `rebase`, `switch`, `commit --amend` and similar) now only match the exact command you gave 👍, `curl -k`/`--insecure` is never auto-approved, and the approval reason says when the classifier was skipped.
