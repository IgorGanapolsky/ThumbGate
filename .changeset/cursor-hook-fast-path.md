---
'thumbgate': patch
---
Cursor hooks run the gates engine with the same lighter options as Claude Code, the Cursor MCP check budget is 5 s instead of 2.5 s, and plain shell reads in Cursor skip the child process (fewer fail-open timeouts).
