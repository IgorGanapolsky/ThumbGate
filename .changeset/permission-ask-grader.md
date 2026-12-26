---
"thumbgate": patch
---

The Stop hook now grades a reply that ends by asking permission. If you already told the agent not to ask (yolo or auto mode, "don't ask me", a go-ahead in the same prompt), the ask is saved as an automated thumbs-down with a "carry on" lesson that is shown to the agent on its next turn. A first ask with no earlier grant is saved as a thumbs-up. Asks about payments, passwords or secrets, and irreversible deletes are never graded. It only detects, records and teaches: it never answers a prompt or changes an agent's permissions. Turn it off with `THUMBGATE_PERMISSION_GRADER=0`. It reads prose asks in Claude Code's Stop hook; it cannot see a host permission dialog the agent did not write.

New: `thumbgate permission-report` lists repeated permission prompts from a record-only log (`thumbgate permission-request` reads Claude Code's PermissionRequest hook payload and prints nothing). For each repeat it names the app setting that would stop the prompt and what else that setting would allow, so you change it yourself; ThumbGate never answers a prompt or writes permission settings. The hook is not registered by `init` yet, so the log fills only once it is added to your hooks.
