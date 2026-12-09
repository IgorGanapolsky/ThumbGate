---
"thumbgate": patch
---

A refusal for a gate an agent can satisfy (such as outbound-message-as-user) now leads with the agent path: save the proof to a file, run `thumbgate satisfy`, resend. It no longer says to ask the person. The refusal also prints which state file and project it looked in, and flags a satisfy saved under a different project. The MCP `satisfy_gate` now defaults to the session folder the hook reads and returns where it saved.
