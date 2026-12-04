# Ship gate: raise the routine PR size limit from 600 to 1,000 changed lines

Status: proposed 2026-12-04, PR #5713.

## Problem

The ship gate (`scripts/ship-policy.js`, run by `.github/workflows/ship-gate.yml`) labels a PR `needs-igor` instead of merging it on green when its changed lines (additions plus deletions, summed over every file) exceed `autoMerge.maxChangedLines` in `config/ship-policy.json`. That limit is 600.

`CLAUDE.md` ("Direct Push and PR Ownership") tells agents to split a PR only when it is over 1,000 changed lines. The two numbers disagree, so a PR of 601 to 1,000 lines that follows the repository's own split rule, touches no sensitive path and passes every test is still labelled for Igor's review on size alone.

Measured with `npm run claude:value` for 2026-11-27 to 2026-12-04: 299 merged PRs, 79 of them labelled `needs-igor` or `igor-review`. Of the 26 whose only reasons were outside the sensitive-path list, most were over the 600-line limit. Igor's standing rule since 2026-12-01 is that the agent merges green PRs itself, and the coordinator asked on 2026-12-04 to stop tagging routine PRs for his review. A `needs-igor` label on a routine PR is noise in his queue and a signal that something needs him when nothing does.

## Goals and non-goals

- Goal: one size threshold across the repository's written rule and the gate: 1,000 changed lines.
- Non-goal: changing which paths need Igor (`humanReviewPaths`), the file-count limit (`maxFiles`, stays 40), the copy-only limits (4,000 lines, 200 files), the secret scan, test requirements or the open-thread rule.
- Non-goal: excluding `package-lock.json` or generated files from the gate's line count (see Accepted trade-offs).

## Plan

Change one value in `config/ship-policy.json`: `autoMerge.maxChangedLines` from `600` to `1000`. No code changes: `scripts/ship-policy.js` already reads the value (`auto.maxChangedLines`, used for the routine limit and as the reference point for the copy-only warning).

Because the ship gate always reads `config/ship-policy.json` from `main`, the new limit takes effect for PRs evaluated after this PR merges, not for this PR itself.

Update the one place in the docs that names the old number (`docs/ops/ship-pipeline.md`, the copy-only paragraph) and the size test in `tests/ship-policy.test.js`.

## Alternatives

- **Keep 600 and change CLAUDE.md to split at 600.** Rejected: smaller splits create more PRs, more CI runs and more review rounds for the same change, which costs tokens and CI minutes without making a routine change safer. Sensitive paths are what need a human; size is a weak proxy.
- **Drop the size limit entirely.** Rejected: a very large PR is genuinely hard to review and more likely to hide unrelated changes. 1,000 keeps a ceiling and matches the existing split rule.
- **Remove paths such as `scripts/gates-engine.js` from `humanReviewPaths`.** Rejected: those paths are safety-critical by design. They are the biggest `needs-igor` source (29 of 79), but under Igor's 2026-12-01 rule they no longer block a merge anyway; only the label remains.
- **Count lines the way CLAUDE.md does (excluding lockfiles and generated files).** Deferred: it needs a code change in `scripts/ship-policy.js` and a definition of "generated". Can be a separate design if lockfile-heavy PRs start tripping the limit.

## Risks

- A routine PR between 601 and 1,000 lines now merges on green without the `needs-igor` label. Every other rule still applies: sensitive paths, author and branch allow-lists, fork rules, deleted-test check, secret scan, required tests and zero open review threads. Rollback is a one-line revert.
- The limit and the CLAUDE.md wording could drift again. The new test pins the 1,000 boundary from both sides (900 routine, 1,100 needs Igor), so a future change to the config fails the test unless the test is updated with it.

## Accepted trade-offs

- **Lockfile lines still count.** The gate sums every file's additions and deletions, including `package-lock.json`, while CLAUDE.md excludes it. The gate is therefore stricter than the written rule for dependency bumps. Accepted: Dependabot PRs follow their own path rule, and a lockfile-heavy agent PR over 1,000 lines getting a label is the safe direction.
- **No change to `maxFiles`.** A 1,000-line PR spread over more than 40 files still needs Igor. Accepted to keep this change to one number.

## Files

- `config/ship-policy.json`: `autoMerge.maxChangedLines` 600 to 1000.
- `docs/ops/ship-pipeline.md`: the copy-only paragraph names 1,000 lines instead of 600.
- `tests/ship-policy.test.js`: the oversize case uses 1,100 lines; a new test checks a 900-line code PR is routine.

## Detailed Implementation Plan

1. In `config/ship-policy.json`, set `"maxChangedLines": 1000` inside `autoMerge` (the copy-only block's own `maxChangedLines: 4000` is unchanged).
2. In `docs/ops/ship-pipeline.md`, change "instead of 600 lines and 40 files" to "instead of 1,000 lines and 40 files".
3. In `tests/ship-policy.test.js`, in the test "sensitive paths, size, unknown author, fork and odd branch each need Igor", change the size case from `additions: 900` to `additions: 1100`. Add a test "a 900-line code PR stays routine under the 1,000-line split rule" that evaluates `file('scripts/a.js', { additions: 900 })` with the test's `routinePr` and expects verdict `auto`.
4. Verify: `node --test tests/ship-policy.test.js` passes (20 tests). After merge, the next routine PR between 601 and 1,000 lines should get the `routine` label rather than `needs-igor`; `npm run claude:value` on 2026-12-11 should show fewer PRs labelled for Igor.
5. Rollback: revert the squash commit. The revert edits `config/ship-policy.json`, which the design-review gate treats as zero-threshold, so the revert PR must link this doc too.
