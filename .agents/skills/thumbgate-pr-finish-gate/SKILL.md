---
name: thumbgate-pr-finish-gate
description: Shift-left pre-push gate for ThumbGate PRs. Checks PR changed-line ceiling (<=1000), GitHub Actions workflow YAML validity, packaged-file budget receipts, CodeQL preflight, and EGM design-review readiness in one command before pushing.
---

# ThumbGate PR Finish Gate

Run this gate before every `git push` on any ThumbGate branch or rescue worktree so broken pushes never waste a 15-minute CI cycle.

## Command

```bash
npm run pr:finish-check
# or against a custom base:
node scripts/pr-finish-check.js --base origin/main --head HEAD
```

## Six checks enforced

1. **PR Size (`<= 1,000` changed lines):** Runs `scripts/pr-size-check.js --base origin/main --head HEAD`. Never push a PR above 1,000 lines; compact formatting or stack with `gh stack`.
2. **Workflow YAML syntax:** Validates every changed `.github/workflows/*.{yml,yaml}` file (including rejecting double-quoted `run: "..." <args>` flow scalars that fail GitHub Actions parsing).
3. **CodeQL preflight (`0` errors):** Runs `scripts/codeql-preflight.js --files ...` on all changed JS/TS files before push.
4. **Changeset check:** Runs `scripts/changeset-check.js` so release-relevant script or `package.json` edits always ship with a `.changeset/*.md` file.
5. **Package-budget receipt check:** Detects when a file listed in `package.json#files` changed without a matching receipt under `tests/package-budget/receipts/`. Whenever a packaged runtime file changes, regenerate the PR receipt LAST and run `node --test tests/package-boundary.test.js`.
6. **EGM design-review gate:** Runs `scripts/egm-preflight.js` (`protectedFiles`) and, if protected paths changed (`billing`, `release`, `gate-logic`), enforces `scripts/design-review-gate.js check --base origin/main` before pushing.

## Invariants

- Never bypass branch protection (`--admin`, `--force`, `--no-verify`).
- Never skip `tests/package-boundary.test.js` after editing a file in `package.json#files`.
- Always fix every `[FAIL]` check locally before pushing.
