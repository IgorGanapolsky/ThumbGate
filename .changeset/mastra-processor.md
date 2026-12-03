---
"thumbgate": minor
---

Mastra adapter: `ThumbGateProcessor` checks every Mastra tool call against your ThumbGate rules before it runs (blocked calls retry the step with the reason) and scrubs secrets and injected instructions from tool results.
