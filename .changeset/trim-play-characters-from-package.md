---
"thumbgate": patch
---

Stop shipping the two /play game art files (public/play-characters-light.json and -dark.json) inside the installable package. They are website art; thumbgate.ai still serves them from public/, and the game page already falls back if they are missing. This shrinks the package by about 240 KB and ends the base64 scan warning on them.
