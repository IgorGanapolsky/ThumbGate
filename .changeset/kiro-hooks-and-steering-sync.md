---
"thumbgate": minor
---

`thumbgate init --agent=kiro` now also writes `.kiro/hooks/thumbgate.json`: a PreToolUse gate (`thumbgate kiro-gate`, non-zero exit blocks) and a Prompt Submit capture (`thumbgate kiro-capture`) that stores a typed thumbs up or down. `thumbgate compass` shows Kiro thumbs, gate checks and blocks. New `thumbgate kiro-sync-steering` writes `.kiro/steering/thumbgate-lessons.md` from stored lessons. `init --agent=kiro --dry-run` and `--wire-hooks` no longer fail with "Could not detect AI agent".
