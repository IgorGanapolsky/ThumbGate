---
"thumbgate": patch
---

Apply Anthropic's cost levers in the Claude client: prompt caching is on by default for the system prompt (`cache: false` opts out), tool caching marks only the last tool definition, and a reply cut off at `max_tokens` is retried once with a 4x cap (at most 64,000; `THUMBGATE_LLM_MAX_TOKENS_RETRY=0` disables it).
