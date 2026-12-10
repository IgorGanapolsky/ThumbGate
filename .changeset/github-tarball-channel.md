---
"thumbgate": patch
---

Add a second install route that does not use the npm registry: `curl -fsSL https://thumbgate.ai/install.sh | sh` installs the newest release tarball from GitHub after checking its SHA-256, and the install page says plainly that the npm copy is delayed while npm reviews our publisher.
