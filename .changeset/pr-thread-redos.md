---
"thumbgate": patch
---

The review-threads checkpoint no longer hangs on commands with many `NAME=value` words (a 160-character command could stall the hook for about a minute through exponential regex backtracking). Same commands are recognised as before.
