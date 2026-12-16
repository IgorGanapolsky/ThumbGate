---
"thumbgate": patch
---

`thumbgate dashboard --open` no longer reuses a stale dashboard server from an older install (which returned the 404 page at /override). It starts this build on the next free port instead.
