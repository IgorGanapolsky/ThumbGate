---
"thumbgate": minor
---

New `thumbgate log`: query ThumbGate's raw logs directly instead of only the lessons distilled from them. `describe` lists the three tables (feedback: every thumb as captured; lessons: what was written from them; decisions: every gate allow/warn/deny on a tool call) with columns, row counts and date range; `search <terms>` gives ranked full-text matches with table and row number; `read <table> <seq> [--to N]` prints the verbatim records around a match; `query "<SELECT ...>"` runs read-only SQL, with a `json` column on every table for `json_extract()`. Read-only and local: the logs load into an in-memory SQLite database per call, only single read-only statements run, text is secret-redacted, and only this project's rows are read unless `--all-projects`. Idea from Hatchery's "The bitter lesson for agent memory", which found agents that search their verbatim event logs at query time match or beat memory systems that compress experience up front.
