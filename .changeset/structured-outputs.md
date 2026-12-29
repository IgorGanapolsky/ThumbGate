---
"thumbgate": patch
---

Claude calls that parse JSON now send a schema (structured outputs). A reply that fails the schema (`schema_enforcement_failed`, new on Claude 5.6) is discarded and retried once, and forced tool_choice is downgraded on 5.6 models.
