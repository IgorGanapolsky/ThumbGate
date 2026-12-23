---
"thumbgate": patch
---

Kiro self-protect no longer blocks plain reads of `.kiro` (ls, cat, grep, find without -delete). It still refuses writes, moves, deletes, redirects, heredocs, inline interpreter code and chained or wrapped variants.
