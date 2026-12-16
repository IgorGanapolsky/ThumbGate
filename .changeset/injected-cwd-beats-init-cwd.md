---
"thumbgate": patch
---

An explicit `cwd` now wins over npm's `INIT_CWD` when ThumbGate picks the project store, so feedback and sync use the project you pass even when run from an npm script.
