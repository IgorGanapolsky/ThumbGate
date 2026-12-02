---
"thumbgate": minor
---

Secret check: an AWS ARN no longer reads as a secret, and a call blocked only by the "likely secret assignment" heuristic can be let through once by the person. ThumbGate shows the person (never the agent) a one-time code; typing `approve S-xxxxxxxx` in chat lets that exact call run once within 10 minutes. Known-format tokens, Sonar findings and content from files or staged changes still always block. Every grant, miss and use is audited. Codes appear only in Claude Code run by a person and in Cursor's `beforeShellExecution` hook; other hosts keep the plain block. Off switch: `THUMBGATE_SECRET_APPROVE_ONCE=0`.
