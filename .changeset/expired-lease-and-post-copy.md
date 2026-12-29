---
"thumbgate": patch
---

An expired task-scope lease now refuses the call again in the default install. The hook had been turning that refusal into a warning, so edits ran under a lapsed lease. This only affects scopes declared with `ttlMs`; renew or clear the scope with `set_task_scope`.

The draft social posts no longer report an incident or a user finding that never happened, and no longer say every matched check blocks.
