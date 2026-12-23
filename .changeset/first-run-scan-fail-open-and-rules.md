---
'thumbgate': patch
---

Upgrade `thumbgate scan` (`scripts/first-run-report.js`) to flag fail-open Claude Code `PreToolUse` hooks missing `onFailure: "block"` (`GHSA-8rxm-722f-5g35`) and count unenforced prohibition rules in `CLAUDE.md` / `AGENTS.md` when no `PreToolUse` hook is wired.
