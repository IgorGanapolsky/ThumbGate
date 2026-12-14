---
"thumbgate": patch
---

The uptime check retries closing its outage issue on the next run when the close fails, instead of leaving the issue open and opening a second one at the next outage.
