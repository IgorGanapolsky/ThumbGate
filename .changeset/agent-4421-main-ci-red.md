---
"thumbgate": patch
---

Scope blocking-floor `extractAffectedFiles` and auto-promoted gate resolution (`getAutoGatesPath` / `getFeedbackLogPath`) to the tool call's effective `cwd` instead of falling back to `process.cwd()` or `env.PWD` (AGENT-4421).
