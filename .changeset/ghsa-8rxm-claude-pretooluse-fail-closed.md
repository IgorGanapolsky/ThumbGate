---
"thumbgate": patch
---

fix(security): set `onFailure: "block"` on Claude Code `PreToolUse` hooks in `hooks/hooks.json` (with `timeout: 15`) and `thumbgate init` (`scripts/auto-wire-hooks.js`, upgrading existing wired hooks in place without truncating cold-cache shim bootstrap, keeping warn-only `PreSkillShellCommand` fail-open) to close `GHSA-8rxm-722f-5g35`.
