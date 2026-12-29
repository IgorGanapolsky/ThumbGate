---
"thumbgate": patch
---

Host compatibility tables now separate "decision verified" (the hook answered deny to a payload) from "consequence verified" (the real app was run and the command was really stopped). Cursor and Codex were never run, so they no longer read as enforced.
