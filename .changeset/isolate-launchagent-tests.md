---
"thumbgate": patch
---

Isolate macOS LaunchAgent schedule creation in `tests/metaclaw-features.test.js` via `THUMBGATE_SCHEDULE_HOME` and `THUMBGATE_SKIP_LAUNCHCTL` so local test runs never write temporary worktree plists into `~/Library/LaunchAgents`.
