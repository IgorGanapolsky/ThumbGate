---
"thumbgate": patch
---

Secret guard: a file read through a command substitution (`cat $(echo test/fixture.mjs)`) is scanned again. The tokenizer left the path as `fixture.mjs)`, so the file was never opened and a likely-secret match was allowed; it is now denied like any other non-local read.
