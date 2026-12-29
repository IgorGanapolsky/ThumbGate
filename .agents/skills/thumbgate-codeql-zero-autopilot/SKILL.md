---
name: thumbgate-codeql-zero-autopilot
description: Keep IgorGanapolsky/ThumbGate at zero open CodeQL alerts. Runs local CodeQL preflight before pushing, fixes open alerts in single-rule PRs without duplicating open PRs, dispatches codeql.yml on main after merge, and verifies open=0 live.
---

# ThumbGate CodeQL zero autopilot

## 1. Local preflight before every commit or push

```bash
# Before git commit (scans staged index content):
node scripts/codeql-preflight.js --staged --advisory
# Before git push (scans committed branch diff vs origin/main):
node scripts/codeql-preflight.js --base origin/main --head HEAD --advisory
```

Fix every error before pushing:
- `codeql/shell-command-injection`: invoke the target binary with `shell: false` instead of `sh -c`.
- `codeql/redos-overlapping-escape`: exclude backslash from negated quote classes (`[^"\\]`) or write a linear character scanner.
- `codeql/incomplete-url-substring-sanitization`: parse with `new URL()` and check `protocol` and `hostname`.
- `codeql/insufficient-password-hash-advisory`: use `crypto.scryptSync` on OAuth or credential-derived values.

## 2. Audit open alerts and open PRs

```bash
gh api 'repos/IgorGanapolsky/ThumbGate/code-scanning/alerts?state=open&per_page=100' \
  --jq '[.[] | {n:.number, rule:.rule.id, sev:.rule.security_severity_level, path:.most_recent_instance.location.path, line:.most_recent_instance.location.start_line}]'
node scripts/pr-drain-triage.js
```

Never open a duplicate PR if an open PR already fixes the same alert; rescue hung CI or mark the existing PR ready instead.

## 3. Fix, merge, and dispatch CodeQL

1. Fix one rule family per PR in an isolated worktree off `origin/main`.
2. Run covering tests and `node scripts/egm-preflight.js --base origin/main --head HEAD`.
3. Open a ready PR and merge on terminal green (never `--admin`, never approve).
4. Immediately dispatch `codeql.yml` on `main` so GitHub closes the alerts instead of waiting for the daily cron:
   ```bash
   gh workflow run codeql.yml --repo IgorGanapolsky/ThumbGate --ref main
   ```
5. Wait for that `codeql.yml` run to complete and verify `CodeQL=0` with `node scripts/autonomous-backlog-preflight.js --claim-receipt`.
