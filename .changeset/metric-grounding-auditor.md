---
"thumbgate": patch
---

Add a metric auditor to the anti-claim Stop hook: test counts, ratios, measured percents and commit SHAs in a reply must appear in real tool output, or the agent gets a reminder (a Stop block under `THUMBGATE_STRICT_ENFORCEMENT=1`).
