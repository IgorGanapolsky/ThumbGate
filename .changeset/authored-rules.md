---
"thumbgate": minor
---

Rules you write first: put block, ask or warn rules for shell commands in `.thumbgate/rules.json` (or `~/.thumbgate/rules.json` for every folder) and the hook enforces them on the next call. Tighten-only through the hook: adding a rule or making one stricter is free, and a weaker edit, a removed rule or a symlinked file keeps every version the hook recorded. Same-user processes outside the hook are out of scope. Broken files fail closed. Guide: `docs/authored-rules.md`. Design and threat model: `docs/designs/2026-12-16-authored-rules-core.md`.
