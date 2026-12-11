---
"thumbgate": patch
---

Fix the adapter proof run that has been red since thumb dedupe landed: its rubric-gate check re-sent the same words as an earlier check, so the dedupe correctly refused it. The check now uses its own words. No product behavior changes.
