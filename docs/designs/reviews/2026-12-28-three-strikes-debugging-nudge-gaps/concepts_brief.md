# Concepts Brief: Close two gaps in the debugging nudge (follow-up to #7013)

- **Date:** 2026-12-28
- **Slug:** `2026-12-28-three-strikes-debugging-nudge-gaps`
- **Target File:** `scripts/three-strikes-gate.js` (follow-up to PR #7013 / `docs/designs/2026-12-19-tg-18-debugging-nudge.md`)
- **Mode:** Autonomous Elephant brief grounded in the repository and user specification

## Core Problems

1. **Non-diagnosis statements lift the debugging-nudge hold:** `hasRootCauseStatement` only checks whether a causal prefix (`Root cause:`, `Why it failed:`, etc.) is followed by at least 15 non-whitespace characters and 3 words. Consequently, `"Root cause: the root cause is still unknown to me"` (or similar statements saying the cause is unknown, unclear, or not yet found) satisfies the regex and releases `fixHold` without any diagnosis.
2. **Piped zero exits mask upstream test failures:** `normalizeCommand` strips trailing `| tail` and `| head` so that `npm test 2>&1 | tail -20` maps to `npm test`. In default bash/sh (without `pipefail`), a failing command piped to `tail` or `head` still exits `0` because `tail`/`head` succeed. `recordResult` treats that zero exit as `npm test` passing, clearing both `fixHold` and `commands['npm test']`.

## Decisions & Constraints

- Keep matching piped runs to the normalized command when they **fail** (`failed(payload) === true`), so failure streaks and failed fix attempts still aggregate under the base command.
- Do **not** treat a zero exit (`!failed(payload)`) from a piped command as a pass unless `pipefail` is enabled before the pipe (and not subsequently disabled with `set +o pipefail` / `unsetopt pipefail`).
- Strip leading `set ... pipefail` (and `setopt pipefail`) prefixes in `normalizeCommand` alongside `cd ... &&` so that a passing `set -o pipefail && npm test | tail -20` (or `;` / newline) normalizes to the held command key (`npm test`) and legitimately clears `fixHold` and strikes.
- Avoid false positives in both checks:
  - Genuine diagnoses mentioning technical terms like `unknown flag --foo` or `config file not found when cwd is relative` must still pass `hasRootCauseStatement`.
  - Quoted `|` characters (for example `node --test --test-name-pattern "a|b"`) and logical OR (`||`) must not be treated as shell pipes.
- Do not modify hooks, settings, other gates, or `config/design-review-policy.json`.
- Add TDD regression tests in `tests/three-strikes-gate.test.js` and a patch changeset in `.changeset/`.
