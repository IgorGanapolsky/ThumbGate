---
"thumbgate": patch
---

Claude Code plugin installs now run the full `gate-check` on every tool call, the same gates `thumbgate init` wires for npm installs, so a force push or `rm -rf /` is denied from the first run with no npm download. Server start no longer waits on an `npm view` lookup that changed nothing, and the marketplace listing's install command names `thumbgate@thumbgate-marketplace`.
