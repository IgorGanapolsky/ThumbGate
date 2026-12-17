---
"thumbgate": patch
---

Eliminate unnecessary `git` subprocess spawns during `PreToolUse` `gate-check` evaluation (cutting typical hook latency from ~250-475ms to ~90-145ms):
- Fingerprint static `[include]`, `[includeIf "gitdir:..."]`, and `[includeIf "hasconfig:remote..."]` git config graphs in `scripts/project-identity.js` so the disk identity cache works safely on multi-profile `~/.gitconfig` setups while still invalidating immediately on any included-file change and failing closed on dynamic `onbranch:` conditions.
- Add pure-`fs` `resolveGitToplevelFast` in `scripts/project-identity.js` (used by `scripts/gates-engine.js`) to avoid spawning `git rev-parse --show-toplevel` on standard repos and linked worktrees.
- Support `skipUnusedGitChecks` in `scripts/operational-integrity.js` (enabled from `scripts/workflow-sentinel.js` and `scripts/gates-engine.js`) so non-publish tool calls skip unused `git ls-tree`, `git cat-file`, `git merge-base`, and `gh` subprocess checks while preserving all publish, release, merge, workflow, and version blockers.
