---
"thumbgate": patch
---

Add TG-14 plan-then-execute check in `scripts/plan-gate.js` and `scripts/hook-pre-tool-use.js` to warn via `PreToolUse` `additionalContext` when a task edits 3+ distinct files with no stated plan.
