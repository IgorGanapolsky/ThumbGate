---
"thumbgate": patch
---

Allow safe feature-branch `git push --force-with-lease` while hardening protected-branch, global-option, and env bypass checks in `scripts/security-baseline.js`, `scripts/gates-engine.js`, and `config/gates/profiles/shared-tree.json` (AGENT-4392, part 2).
