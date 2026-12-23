---
"thumbgate": patch
---

`thumbgate init --agent=kiro --global` also writes `~/.kiro/hooks/thumbgate.json`, so Kiro CLI V3 captures typed thumbs and runs the gate check in every folder instead of only the project where `init` ran. Those hooks keep thumbs and lessons in a shared `~/.thumbgate/kiro` for folders with no store of their own, so no repo gets a `.thumbgate/` folder. Not yet tested in a live Kiro.
