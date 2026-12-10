---
"thumbgate": minor
---

The silent runtime update now also reads the GitHub release channel when npm's `latest` is not ahead of the runtime, so installs keep moving while npm publishing is paused. Same cooldown, self-test and rollback; the tarball is checked against a SHA-256 that must agree in two files. Opt out with THUMBGATE_UPDATE_CHANNEL=0.
