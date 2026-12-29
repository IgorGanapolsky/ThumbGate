---
"thumbgate": patch
---

The commit secret scan finds a JWT written after `base64,` again when it crosses the 64 KB scan window. Only a data URI too long to carry is skipped, so inline source maps still pass.
