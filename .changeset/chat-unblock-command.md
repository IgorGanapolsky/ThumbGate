---
"thumbgate": patch
---

Add a one-line human chat override (`unblock <gate-id>: <reason>`, optional `for <ttl>`, and `unblock holds`) in `UserPromptSubmit` so operators can unblock non-catastrophic gates directly in chat without opening the dashboard or using a `!` shell prefix, while keeping agent self-unblocks and catastrophic/secret/self-protect hard blocks strictly refused. Update `CLAUDE.md` to match the human-only override contract.
