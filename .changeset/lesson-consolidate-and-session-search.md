---
"thumbgate": minor
---

New `thumbgate lesson-consolidate`: finds near-duplicate lessons (same signal, near-identical text) and lessons about files that are gone. It only reports by default; `--apply` marks them demoted, which every lesson reader already skips, after saving a backup of `memory-log.jsonl` next to it. Nothing is deleted.

New `thumbgate sessions <query>`: searches this project's past Claude Code sessions (every word must match), shows short secret-redacted snippets, and lists the ThumbGate lessons each session was shown. Read-only and local; `--all-projects` widens it, and folders excluded from ThumbGate are never read.
