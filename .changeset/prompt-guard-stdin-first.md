---
"thumbgate": patch
---

Prompt secret guard now reads the real hook message first and only falls back to the prompt environment variables, so a stale variable can no longer block every message.
