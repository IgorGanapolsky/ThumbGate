---
"thumbgate": patch
---

The read-only exemptions added for plain `curl` GETs and read-named npm scripts are stricter: a line break, a clustered or attached curl option (`-fsSLo file`, `-dsecret=1`, `-XPOST`) or a config file no longer counts as a plain read.
