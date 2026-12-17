---
"thumbgate": patch
---

Auto-wire or repair the Claude Code status line (`👍/👎` counts and Dashboard link) on plugin session-start when no status line is set, detect and migrate duplicate standalone `mcpServers.thumbgate` entries alongside `plugin:thumbgate:thumbgate` in `doctor` and `session-start`, and stop printing the `"admin override, go ahead"` hint on non-overridable hard blocks such as `self-protect-hooks-disable` and `force-push`.
