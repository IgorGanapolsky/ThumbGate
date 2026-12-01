---
"thumbgate": patch
---

Fix from an outside review of the scorecard:

- A Teams or Slack message posted as a person (their user token, a Graph chat send, or an MCP send tool) is refused unless the claim gate's proof was saved to a file and passed as evidence with `thumbgate satisfy --gate outbound_send_evidence --evidence <path>` (or the `satisfy_gate` tool). Free text, a missing file, an empty file or a file changed after it was given does not count (the file's path and SHA-256 are recorded), the condition state cannot be written by an agent directly, and `thumbgate unblock` cannot lift it. Bot webhooks still only warn, and commands that only mention a chat endpoint (a single line of plain `git commit`, grep, echo, cat and similar, judged on the whole command) are not flagged.
