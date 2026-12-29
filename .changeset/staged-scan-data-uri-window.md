---
"thumbgate": patch
---

Restore the size limit on the commit-scan diff temp file while git writes it. git runs under a Node child that stops it at the cap, with no shell.
