---
"thumbgate": minor
---

Add `thumbgate scorecard`: a 9-bar, 100-point proof that ThumbGate prevents repeat mistakes, measured from local logs. It replays Claude Code transcripts and the audit trail against every thumbs-down to get the 30-day repeat rate, counts thumbs-downs that have a check that would catch them, overridden blocks, golden examples, the all-projects thumb count, the 30-day approval rate, PreToolUse hook p95, contradictory trend stats and warnings per session. A bar that cannot be measured scores 0. `gate-check` now logs its own time to `~/.thumbgate/hook-timing.jsonl` (set `THUMBGATE_HOOK_TIMING=0` to turn it off).
