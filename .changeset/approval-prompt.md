---
"thumbgate": patch
---

Approval gates in strict mode now show Claude Code's own permission prompt, so the person approves a held call with one key instead of reading a deny log line. Only where Claude Code shows that prompt to a person (not in bypass mode, autonomous runs or other agents); `THUMBGATE_APPROVAL_PROMPT=0` keeps the old deny.
