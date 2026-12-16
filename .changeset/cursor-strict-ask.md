---
"thumbgate": patch
---

Cursor and strict mode (#6343): Cursor shell and MCP calls now run the security baseline, a baseline ask becomes Cursor's ask prompt instead of an allow, warnings carry their text, and strict mode turns high-risk warnings (destructive delete, data loss, secret) into an ask on Claude Code and Cursor. On Cursor preToolUse, where ask is not enforced, strict mode denies.
