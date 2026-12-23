---
"thumbgate": patch
---

fix(steward): the Stale PR Steward updates at most three ready PRs per run, oldest first, and defers branch updates while 20 or more Actions runs are queued or the queue depth cannot be read.
