---
"thumbgate": patch
---

Restore `tool_input.cwd` precedence over session `options.cwd` in `resolveRepoRoot`, `extractAffectedFiles`, `gateExecution`, and `matchGate` (`protected-branch-push`) while keeping `input.cwd` fallback when `tool_input.cwd` is omitted (`AGENT-4481`).
