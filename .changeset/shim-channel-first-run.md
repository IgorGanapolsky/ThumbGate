---
"thumbgate": patch
---

The hook shim now installs its first runtime from the SHA-256-verified GitHub release channel instead of `npx thumbgate@latest`, so a fresh `thumbgate init` install runs the newest build while npm publishing is suspended. Any download or hash problem falls back to npx, and `THUMBGATE_UPDATE_CHANNEL=0` turns it off.
