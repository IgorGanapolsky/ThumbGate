---
"thumbgate": patch
---

Remove 13 unused planning scripts from the npm bundle (no caller in the CLI, hooks, server, docs or site); only their own unit tests referenced them.
