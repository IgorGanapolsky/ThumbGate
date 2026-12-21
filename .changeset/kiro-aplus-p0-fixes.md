---
"thumbgate": patch
---

Fix four Kiro A+ P0 issues:
- Capture typed thumbs up/down and overrides from Kiro `userPromptSubmit` and Cursor `beforeSubmitPrompt` payloads (including `user_prompt`/`userPrompt`/`message` fields and payload `cwd` project routing) with a 1-line confirmation in agent context.
- Allow pure count-only `.env` checks (`grep -c`, `rg -c`, `cat .env | wc -l`) in `secret-exfiltration` while keeping value reads, context flags, redirects, and chained bypasses hard-denied.
- Make `tg-sec-persistence` consistently block LaunchAgent installs (including inline Python/Node, `plutil`, `defaults`, and flag-prefixed `launchctl`) and report the plist file and program it runs.
- Fix `gate-stats` misclassifying `security-baseline` and `self-protect-*` denials as `Warned` (`Refused: 0`) under default posture.
