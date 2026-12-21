---
"thumbgate": patch
---

Add behavior-tag RLHF scoring loop (`scripts/behavior-tag-loop.js`) wired into `session-start`:
- Fixed 30-tag behavior taxonomy and deterministic tagger so thumbs-up and thumbs-down signals accumulate credit across sessions.
- 30-day half-life decayed scoring (+1.0 explicit up, -1.5 explicit down, 0.25x weak signals, 60-day expiry to zero, >=3 signals minimum).
- Injects at most 5 lines at session start (top-2 "Keep doing" + top-3 "Stop doing" with quoted examples).
- Positive warning suppression helper that strictly refuses to weaken hard security gates, human-governed `kb --tier draft` promotion candidates, and a 100-point loop scorecard (`exitCode: 0` only at 100).
