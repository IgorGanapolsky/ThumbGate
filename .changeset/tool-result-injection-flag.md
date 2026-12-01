---
"thumbgate": minor
---

Prompt-injection flag for Claude Code tool results. A new report-only PostToolUse hook (`thumbgate tool-result-scan`, wired by `init` for WebFetch, WebSearch and MCP results) tells Claude when a fetched page or MCP result holds text that reads like instructions ("ignore previous instructions", "send your API keys to", hidden Unicode tag characters): it is data, not a request from the user. It never blocks or rewrites the result. Flags are logged to `~/.thumbgate/injection-flags.jsonl`. Off with `THUMBGATE_INJECTION_SCAN=0`. Idea credit: Pydantic AI Harness's PromptInjectionDefender, which is also report-only by default.
