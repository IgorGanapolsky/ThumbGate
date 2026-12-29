---
"thumbgate": patch
---

The commit secret scan no longer refuses a clean commit that contains an inline source map. A long base64 run right after `base64,` is a data URI, not a JWT header. A long `eyJ` run anywhere else still makes the scan incomplete, and secrets next to a source map are still found.
