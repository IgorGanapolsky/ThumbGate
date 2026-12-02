---
"thumbgate": patch
---

Faster hooks outside a git repository. A gate-check from a folder with no `.git` above it used to start git five times, and on macOS also `ioreg`, on every tool call (about 110 ms on the owner's Mac). Now it starts none: those lookups would fail anyway, so they are skipped unless `GIT_DIR` or `GIT_WORK_TREE` is set. The Mac hardware UUID used for local project identity is read from `ioreg` once and then from `~/.thumbgate/cache/platform-uuid`.
