---
"thumbgate": patch
---

The meta-agent Stop hook now runs only when the feedback log changed since its last run, and never makes an LLM call when there are no recent failures. The EGM prompt hook injects each guidance block once per session instead of on every prompt. Both cut repeated token spend at every agent turn.
