---
"thumbgate": patch
---

Serve Markdown copies of the public marketing pages for agents: add .md to a page URL (for example /how-it-works.md) or send Accept: text/markdown. HTML pages now point to their Markdown copy with a Link header and Vary: Accept. The idea comes from Glintbase's agent-readiness checks.
