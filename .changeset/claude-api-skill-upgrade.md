---
"thumbgate": patch
---

The built-in Claude client now follows Anthropic's claude-api skill. Default models are `claude-haiku-5-5` (fast), `claude-sonnet-5-5` (smart) and a new `claude-opus-5-5` (deep). It no longer sends `temperature` or a forced `tool_choice` to models that reject them, supports `effort`, streams large `max_tokens` requests, treats a `refusal` stop as a traced null result, and adds `countClaudeTokens`. Claude 5.5 prices and model candidates are added.
