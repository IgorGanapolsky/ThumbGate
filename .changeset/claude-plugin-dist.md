---
"thumbgate": patch
---

Build a plugin-only tree (no `overrides`, pure-JavaScript dependencies and a lockfile) on a `claude-plugin-dist` branch for the Claude Code plugin install, so installing the plugin no longer prints "packages skipped because package.json sets overrides" and its packages are installed.
