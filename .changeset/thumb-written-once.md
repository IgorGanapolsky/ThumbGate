---
"thumbgate": patch
---

A thumb is now written once across the logs: capture skips a thumb another log already holds, and the read path removes duplicates the logs already contain, so counters no longer double count.
