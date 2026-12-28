---
"thumbgate": patch
---

Upgrade `scripts/pr-hygiene-guard.js` pre-merge security tripwire to hard-block Ready PRs across all 6 recurring CodeQL smell classes (`js/bad-tag-filter`, `js/regex-injection`, `js/insufficient-password-hash`, `js/incomplete-url-substring-sanitization`, `js/bad-code-sanitization`, `js/polynomial-redos`) while keeping Draft PRs warning-only and supporting auditable `Allow-Security-Smell:` waivers.
