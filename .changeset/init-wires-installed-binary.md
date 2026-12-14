---
"thumbgate": patch
---

`thumbgate init` and the repo bootstrap now wire the MCP server as the installed `thumbgate serve` command instead of `npx thumbgate@latest`, so they no longer depend on the npm registry.
