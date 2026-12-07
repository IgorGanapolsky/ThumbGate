---
"thumbgate": minor
---

Every refusal on ThumbGate's own files now shows how you approve it: type `approve <file> — <why>` in chat, run `npx thumbgate approve <file> --reason "<why>"` in a terminal (real terminal and typed word required), or use the new dashboard panel. One file, one hour, an audit receipt. The terminal command and dashboard panel are person-only; `~/.thumbgate/governance-state.json` (where approvals live) is now protected from agent edits.
