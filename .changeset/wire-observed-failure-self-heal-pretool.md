---
"thumbgate": patch
---

Wire `observed-failure-learner.evaluate()` into `scripts/hook-pre-tool-use.js` (PreToolUse) so repeated Bash failures surface reminders, `# thumbgate:proceed` overrides, opt-in same-session deny, and self-healing counts in `thumbgate improve`.
