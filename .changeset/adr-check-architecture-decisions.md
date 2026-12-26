---
"thumbgate": patch
---

New read-only command `thumbgate adr-check [dir]`: reads the architecture decision records in a repo and shows, for each command a decision forbids, whether ThumbGate would block it, ask a person, warn, or allow it with no check. `--check` exits 2 when a forbidden command has no check, for CI.
