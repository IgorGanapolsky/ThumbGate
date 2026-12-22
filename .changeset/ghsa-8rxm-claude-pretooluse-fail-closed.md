---
"thumbgate": patch
---

fix(security): set `onFailure: "block"` and `timeout: 15` on Claude Code `PreToolUse` hooks in `hooks/hooks.json` and `thumbgate init` (`scripts/auto-wire-hooks.js`), upgrading existing wired Claude hooks in place so crashed, missing, or invalid-output hooks fail closed (`GHSA-8rxm-722f-5g35`).
