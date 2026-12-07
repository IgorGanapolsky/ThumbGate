---
"thumbgate": patch
---

The tool-result scan (web fetch, web search and MCP results) now also warns when a result holds credential-looking values. Warn only: the result is not rewritten, the log records the tool and the kinds of secret and never the values, and `THUMBGATE_SECRET_SCAN=0` turns it off. Bash, Read and other local tool results are not covered by this hook.
