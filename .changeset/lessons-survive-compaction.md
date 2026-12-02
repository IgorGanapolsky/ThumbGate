---
"thumbgate": minor
---

Lessons survive compaction: when Claude Code compacts a long session, the next SessionStart (`"source": "compact"`) re-shows the lessons that session already saw, so a warning from an hour ago is not lost in the summary (`THUMBGATE_COMPACT_CARRYOVER=0` turns it off). Injected lessons now say which way they point: "Keep doing" for a thumbs-up, "Do instead" for a thumbs-down fix, and "Avoid" for a bare mistake. Held-out lessons are never carried over.

New `thumbgate lesson-drift [--json]`: lists lessons that only name project files which no longer exist, so they can be retired or rewritten (report-only).
