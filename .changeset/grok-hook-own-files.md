---
"thumbgate": patch
---

The Grok Build and Cursor plugin hooks run ThumbGate from the repository the plugin was installed from, when that copy is on disk, instead of waiting for npm (which serves the frozen 1.93.0). The backstop and /grok page no longer send people to `npx thumbgate doctor` for a slow first check.
