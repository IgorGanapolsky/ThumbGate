---
"thumbgate": patch
---

Cursor shell gate no longer blocks every command when its check is slow or its runtime is broken. The check now runs under a 6-second budget (`THUMBGATE_CURSOR_GATE_BUDGET_MS`), well under Cursor's 10-second hook timeout. If it cannot finish, or a native module such as better-sqlite3 does not load, every call that blocks by default (catastrophic commands, secrets, self-protect, money, holds, protected-branch pushes and blocks earned from your own thumbs-down) is still denied, strict mode denies, and anything else is allowed with a warning that names `npx thumbgate doctor`. The runtime auto-update now rebuilds better-sqlite3 after an install that had to skip scripts, and refuses to swap in a runtime whose native modules stop loading compared with the current one, or whose Cursor check does not answer a plain allow.
