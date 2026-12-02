---
"thumbgate": minor
---

Memory controls. `npx thumbgate memory-export [--out <dir>]` writes everything ThumbGate remembers for the project to a folder of Markdown files: one file per active lesson (with id, signal, time and tags), `rules.md` with the learned rules, and the notes Claude kept through the memory tool. Secrets are redacted, demoted lessons and other projects' lessons are left out, and nothing in the store changes; it refuses to write into a non-empty folder. The memory tool also gets a read-only mode: `THUMBGATE_MEMORY_TOOL=read` lists `claude_memory` but refuses every write (`createMemoryTool({ readOnly: true })` in code), so an agent can read notes and rules without changing them.
