---
"thumbgate": minor
---

Every thumbs-down with a recorded command now becomes a check. The daily cycle (`thumbgate improve`, started at session start) drafts a pattern from the command, backtests it on the last 30 days of Claude Code transcripts, and turns it into a blocking check only when under 2% of its matches were calls the person let through (with at least 50 calls to test on). Otherwise the check warns and says why. A blocking check that gets overridden past 2% is demoted to a warning on the next run, and `thumbgate unblock` still works on it. Checks live in `lesson-checks.json` beside the auto-promoted gates; `THUMBGATE_PROOF_LOOP=0` turns the loop off. The daily cycle also records the proof scorecard for week-over-week comparison.
