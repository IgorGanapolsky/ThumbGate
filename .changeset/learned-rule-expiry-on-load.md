---
"thumbgate": patch
---

Learned rules now stop applying as soon as their 90-day expiry passes. Before, the expiry only took effect after the next thumbs-down rewrote the rules file, so an expired rule kept warning until then. The gate now skips expired learned rules when it loads them (a rule that fired within the last 90 days still stays), with no network call and no file write in the hook.
