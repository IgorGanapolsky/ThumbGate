---
"thumbgate": minor
---

Add first-class Kiro IDE & CLI integration closing the full feedback-to-enforcement loop with zero Kiro credits:
- **`thumbgate init --agent kiro` (and auto-detect):** writes `~/.kiro/hooks/thumbgate.json` (`UserPromptSubmit`, `PreToolUse`, `Stop`), merges `autoApprove` for ThumbGate feedback/lesson/gate tools into `~/.kiro/settings/mcp.json` without touching other servers or metadata, and generates `~/.kiro/steering/thumbgate-lessons.md` (`inclusion: always`).
- **Zero-credit auto-capture (`kiro-prompt` + `kiro-stop`):** spots `👍`/`👎`, `thumbs up`/`thumbs down`, `wonderful job`, and similar praise/complaints from stdin JSON or `USER_PROMPT` env, accepts Kiro session IDs, attaches the previous assistant reply automatically, and refreshes Kiro steering rules immediately.
- **PreToolUse blocking (`kiro-gate`):** normalizes Kiro tool names (`shell`, `execute_bash`, `write`, `fs_write`, `edit`, `fs_replace`, `read`, MCP tools) into ThumbGate's gate engine, exits with code `2` + stderr on denials, and self-protects `.kiro/hooks/thumbgate.json`.
- **Client-agnostic `capture_feedback` schema & repeat-prevention benchmark (`tests/kiro-integration.test.js`):** verifies 0/4 repeated mistakes in a fresh Kiro session and 1-turn `feedback_stats` reflection.
