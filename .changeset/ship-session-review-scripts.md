---
"thumbgate": patch
---

The npm package now ships `scripts/session-review.js`, which the plugin hooks load, so a packed install no longer fails to find it. The private history distiller stays out of the package; the review already falls back without it.
