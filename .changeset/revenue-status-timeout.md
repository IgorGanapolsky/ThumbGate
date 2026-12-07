---
"thumbgate": patch
---

Fix `npm run revenue:truth` falling back to local data and blaming a stale operator key: the hosted billing summary (about 32s for lifetime) now has a 45s timeout instead of 15s.
