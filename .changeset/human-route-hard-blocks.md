---
"thumbgate": patch
---

Override path fixes from the Dec 2026 admin-override research: hard-block refusals tell the agent to stop and give the person the branch, the expected remote SHA and why, and the person runs it in their own terminal. The docs, skill and refusal no longer suggest `--force-with-lease` (the default gate denies it). `unblock holds` is refused for an agent caller and the docs say a thumbs-down hold is the person's to release. An unreadable `--ttl` is an error instead of a silent 1h. An expired override is swept and its re-lock is written to the audit log. The dashboard says when a project has no thumbs while other projects do.
