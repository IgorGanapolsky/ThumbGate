---
"thumbgate": patch
---

Fix the Dec 17 hard-block & `/override` approval UX field report: stop `interpreter_exfil` in `scripts/secret-scanner.js` from bleeding past a heredoc's closing delimiter into a separate `with-secrets ... -- sh -c 'curl ...'` command; show full secret-redacted commands, tool names, and block reasons on `/override` with a "Waiting for your approval" section, plain armed/empty-state summary, and actionable per-gate explanations on hard blocks.
