---
"thumbgate": patch
---

Stream >16 MB staged diffs and added files through an unlinked temp FD with 64 KiB line windowing in `scripts/staged-secret-gate.js` so large merges from `main` no longer fail with `ENOBUFS` (closes #7101).
