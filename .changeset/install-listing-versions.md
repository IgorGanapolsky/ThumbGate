---
"thumbgate": patch
---

The install page no longer shows stale listing versions (it said VS Code 1.28.1, Open VSX 1.40.10 and MCP Registry 1.39.1 while all three were on 1.60.0). It now says each listing is republished by the release workflow and checked daily against npm, keeps the GitHub Release VSIX fallback, and links the latest GitHub Release. `scripts/sync-version.js` keeps the page's `softwareVersion` on the npm version, and a test fails if an old release number reappears on the page.
