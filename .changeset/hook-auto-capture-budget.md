---
"thumbgate": patch
---

Keep the UserPromptSubmit capture hook under the host's 30 s limit. `hook-auto-capture` now runs under a time budget (`THUMBGATE_CAPTURE_BUDGET_MS`, default 8 s): a slow capture on a large store answers in time, logs a TIMEOUT line that `doctor` counts, and keeps running in the background to finish saving the thumb. On a synthetic 9-log store of 50 MB each it took 15 s before and 8 s now; at 200 MB each, 64 s before and about 8 s now. Field report, 9 Dec 2026.
