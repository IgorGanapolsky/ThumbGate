---
"thumbgate": patch
---

Hook timeout no longer blocks ordinary edits: the product name is not treated as agent config, the default time budget is 4000 ms, and a config-touching call that times out passes the hard-block floor with a loud warning. Strict mode still denies; secret, catastrophic and self-protect blocks stay hard denies.
