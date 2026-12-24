---
"thumbgate": patch
---

`thumbgate init --agent=kiro --global` also writes `~/.kiro/hooks/thumbgate.json`, so Kiro CLI V3 captures typed thumbs and runs the gate check in every folder instead of only the project where `init` ran. A folder with no store of its own gets one under `~/.thumbgate/kiro/<id>`, so no repo gets a `.thumbgate/` folder and projects stay apart. A project's own Kiro hook file is kept, and the global hooks step aside there. These global stores have not been tested in a live Kiro.
