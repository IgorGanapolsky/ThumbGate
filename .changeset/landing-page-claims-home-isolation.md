---
"thumbgate": patch
---

Isolate `HOME` and `USERPROFILE` in `tests/landing-page-claims.test.js` subprocesses so local operator overrides in `~/.thumbgate` cannot break test or pre-push determinism.
