---
"thumbgate": patch
---

The anti-babysitting reply gate now catches status-list hand-offs ("these items still need you", "it needs your login", "that's your call", a bullet that starts "Reconnect…" or "Top up…"), and still lets approval questions and "nothing needs you" through. Inside the ThumbGate repo, `thumbgate cloud-setup` now also wires that reply gate, so running it after a repo is attached mid-session restores every hook.
