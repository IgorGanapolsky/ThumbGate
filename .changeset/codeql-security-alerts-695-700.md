---
"thumbgate": patch
---

Harden credential digests in `scripts/license-file.js` and `scripts/free-account-key.js` with memory-hard `scryptSync` (matching `src/api/server.js`) and resolve all 6 open CodeQL alerts (`#695`–`#700`).
