---
"thumbgate": patch
---

The install page shows the current VS Code Marketplace, Open VSX and MCP Registry versions (all 1.60.0; it said 1.28.1, 1.40.10 and 1.39.1) and links the latest GitHub Release. `scripts/sync-version.js` now rewrites those listing versions and the page's `softwareVersion` on every release, and a test fails if any other release number appears on the page.
