---
"thumbgate": patch
---

Ship `scripts/history-distiller.js` in the npm package. `scripts/session-review.js` requires it, so the packed CLI could fail to load session review.
