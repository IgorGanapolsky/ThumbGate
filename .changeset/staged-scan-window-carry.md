---
"thumbgate": patch
---

The commit secret scan keeps reporting a normal-length JWT that follows `base64,` and crosses a scan window. Only an oversized data-URI run is skipped.
