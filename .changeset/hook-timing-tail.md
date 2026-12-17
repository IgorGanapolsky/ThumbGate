---
"thumbgate": patch
---

Hook timing log trim reads only the newest half MB from the end instead of the whole file, so a PreToolUse hook never reads a growing log whole (and `big-store-hook` no longer fails on 1% of hook calls).
