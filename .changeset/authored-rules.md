---
"thumbgate": minor
---

Rules you write first: put block, ask or warn rules in `.thumbgate/rules.json` (or `~/.thumbgate/rules.json` for every folder) and the hook enforces them on the next call. This release is tighten-only: adding a rule or making one stricter is free, and nothing weakens one. A weaker edit, a removed rule, a symlinked file or a deleted ledger copy keeps every version the hook recorded. Broken files fail closed. Design and threat model: `docs/designs/2026-12-16-authored-rules-core.md`.
