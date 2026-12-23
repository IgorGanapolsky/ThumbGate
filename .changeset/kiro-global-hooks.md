---
"thumbgate": patch
---

`thumbgate init --agent=kiro --global` also writes `~/.kiro/hooks/thumbgate.json`, so Kiro CLI V3 captures typed thumbs and runs the gate check in every folder instead of only the project where `init` ran.
