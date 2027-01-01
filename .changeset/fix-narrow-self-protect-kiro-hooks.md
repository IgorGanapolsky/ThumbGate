---
"thumbgate": patch
---

Narrow `self-protect-kiro-hooks` in `scripts/kiro-hook-gate.js` so shell commands targeting non-hook sibling paths under `.kiro/` (such as `~/.kiro/crew/token_signing.key` or `.kiro/steering/...`) are no longer false-positive blocked, while continuing to deny mutations of `.kiro/hooks`, whole-`.kiro` directory wipes, globs/variables/escapes directly under `.kiro/`, and `..` path traversals.
