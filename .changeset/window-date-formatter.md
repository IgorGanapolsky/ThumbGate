---
"thumbgate": patch
---

Date-window filters reuse one date formatter per time zone instead of making one per log row. The hosted billing summary took over 40 seconds and answered its first caller with 503; on test logs of similar size it now takes about a third of the time, with the same numbers.
