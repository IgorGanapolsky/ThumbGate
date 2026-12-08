---
"thumbgate": patch
---

The secret guard no longer hard-denies harmless local calls. A look-alike match ("Likely secret assignment") inside a call that only reads or edits local files (grep, sed, cat, and an in-place `sed -i` substitution with no `e` or `w` flag) now warns like a local read does; a camelCase, PascalCase or SCREAMING_SNAKE identifier value is a name, not a secret; and a denied look-alike now says how to reword the call instead of a bare "no override". Real key formats, uploads, redirects, heredocs and anything that reaches the network stay denied. Field report, 8 Dec 2026.
