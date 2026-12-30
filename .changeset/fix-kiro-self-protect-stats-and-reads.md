---
"thumbgate": patch
---

Allow inert read-only shell commands and read pipelines (`rg`, `cat | grep`) naming `.kiro` paths under `self-protect-kiro-hooks`, and record `self-protect-kiro-hooks` denials in `audit-trail.jsonl` so `thumbgate gate-stats` counts them as refusals.
