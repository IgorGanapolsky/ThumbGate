# Ship gate: raise the routine PR size limit from 600 to 1,000 changed lines

Status: proposed 2026-12-04, PR #5713.

Context: Igor Ganapolsky owns the repository. The coordinator is the project's lead Claude agent, which relays Igor's standing rules to working threads. `needs-igor` is the label the ship gate sets when a PR does not qualify for automatic merge; `igor-review` is a separate label only Igor adds to hold a PR for himself.

## Problem

The ship gate (`scripts/ship-policy.js`, run by `.github/workflows/ship-gate.yml`) gives a PR the verdict `human` and the label `needs-igor`, instead of the verdict `auto` and the label `routine`, when its changed lines (additions plus deletions, summed over every file) exceed `autoMerge.maxChangedLines` in `config/ship-policy.json`. That limit is 600. The gate's `merge` job runs only on an `auto` verdict (`ship-gate.yml`, `merge` job condition), so a `needs-igor` PR is not merged by the gate: it waits for an agent to merge it by hand.

`CLAUDE.md` ("Direct Push and PR Ownership") tells agents to split a PR only when it is over 1,000 changed lines. The two numbers disagree, so a PR of 601 to 1,000 lines that follows the repository's own split rule, touches no sensitive path and passes every test is still labelled for Igor's review on size alone.

Measured with `npm run claude:value` (`scripts/claude-code-value.js`, a weekly report of merged PRs over GitHub REST) for 2026-11-27 to 2026-12-04: 299 merged PRs, 79 of them labelled `needs-igor` or `igor-review`. 53 of the 79 had a sensitive path as a reason; most of the remaining 26 were over the 600-line limit. How many of those 26 were between 601 and 1,000 lines with 40 files or fewer (the only PRs whose outcome this change alters) was not counted per PR. Igor's standing rule since 2026-12-01 is that the agent merges green PRs itself, and the coordinator asked on 2026-12-04 to stop tagging routine PRs for his review. For a routine PR the label costs a manual merge step that the gate would otherwise do, and it signals to Igor that something needs him when nothing does.

## Goals and non-goals

- Goal: one size threshold across the repository's written rule and the gate: 1,000 changed lines.
- Non-goal: changing which paths need Igor (`humanReviewPaths`), the file-count limit (`maxFiles`, stays 40), the copy-only limits (4,000 lines, 200 files), the secret scan, test requirements or the open-thread rule.
- Non-goal: excluding `package-lock.json` or generated files from the gate's line count (see Accepted trade-offs).

## Plan

Change one value in `config/ship-policy.json`: `autoMerge.maxChangedLines` from `600` to `1000`. No code changes: `scripts/ship-policy.js` already reads the value. The gate fails the size rule only when changed lines are greater than the limit, so a PR of exactly 1,000 lines is routine and 1,001 is not, matching CLAUDE.md's "over 1,000".

The same value is the reference point for the copy-only warning. A copy-only PR is one whose every file matches `copyOnly.paths` (page copy, docs, `.changeset` notes, tests; legal pages excluded); it gets the larger copy-only limits, and the gate adds a warning saying so when the PR is over the routine limits. After this change that warning appears only for copy-only PRs over 1,000 lines or 40 files. It is informational and never changes the verdict.

Because the ship gate always reads `config/ship-policy.json` from `main`, the new limit takes effect for PRs evaluated after this PR merges, not for this PR itself.

Update the one place in the docs that names the old number (`docs/ops/ship-pipeline.md`, the copy-only paragraph) and the size test in `tests/ship-policy.test.js`.

## Alternatives

- **Keep 600 and change CLAUDE.md to split at 600.** Rejected: smaller splits create more PRs, more CI runs and more review rounds for the same change, which costs tokens and CI minutes without making a routine change safer. Sensitive paths are what need a human; size is a weak proxy.
- **Drop the size limit entirely.** Rejected: a very large PR is genuinely hard to review and more likely to hide unrelated changes. 1,000 keeps a ceiling and matches the existing split rule.
- **Remove paths such as `scripts/gates-engine.js` from `humanReviewPaths`.** Rejected: those paths are safety-critical by design. They are the biggest `needs-igor` source (29 of 79). Under Igor's 2026-12-01 rule an agent merges them by hand once green with zero open threads, so keeping them off auto-merge costs a manual step, not a stall.
- **Count lines the way CLAUDE.md does (excluding lockfiles and generated files).** Deferred: it needs a code change in `scripts/ship-policy.js` and a definition of "generated". Can be a separate design if lockfile-heavy PRs start tripping the limit.

## Risks

- A routine PR between 601 and 1,000 lines now merges on green without the `needs-igor` label. Every other rule still applies: sensitive paths, author and branch allow-lists, fork rules, deleted-test check, secret scan, required tests and zero open review threads. Rollback is reverting the squash commit (see the implementation plan).
- The limit and the CLAUDE.md wording could drift again. The test asserts `maxChangedLines` is exactly 1000 and checks that 1,000 changed lines is routine and 1,001 is not, so any change to the config value fails the test. The CLAUDE.md and `docs/ops/ship-pipeline.md` wording is not tested; a drift there is caught only by review.

## Accepted trade-offs

- **Lockfile lines still count.** The gate sums every file's additions and deletions, including `package-lock.json`, while CLAUDE.md excludes it. The gate is therefore stricter than the written rule for dependency bumps. Dependabot PRs skip the size check (they may only touch dependency manifests, `dependabotAllowedPaths`), but an agent PR that adds a dependency can pass 1,000 lines through the lockfile alone and be labelled. Accepted as the safe direction; how often this happens was not measured.
- **Less review on the 601-1,000 line band.** These PRs now merge on green without a human glance. Nothing requires that an AI review actually ran (the gate blocks only on open threads, and CodeRabbit's free tier is rate-limited), and the gate selects tests by changed file names, with the full suite only on release tags. Accepted because a person reviewed none of these PRs before either (the agent merged them by hand). Mitigation: the weekly `npm run claude:value` run tracks reverts (0 of 299 in the baseline week); a revert of a PR in this band is the signal to lower the limit again.
- **No change to `maxFiles`.** A 1,000-line PR spread over more than 40 files still needs Igor. Accepted to keep this change to one number.

## Files

- `config/ship-policy.json`: `autoMerge.maxChangedLines` 600 to 1000.
- `docs/ops/ship-pipeline.md`: the copy-only paragraph names 1,000 lines instead of 600.
- `tests/ship-policy.test.js`: the oversize case uses 1,100 lines; a new test pins the limit at exactly 1,000.
- `docs/designs/2026-12-04-routine-size-limit-1000.md` and its reviews under `docs/designs/reviews/2026-12-04-routine-size-limit-1000/`: this design.

## Detailed Implementation Plan

1. In `config/ship-policy.json`, set `"maxChangedLines": 1000` inside `autoMerge` (the copy-only block's own `maxChangedLines: 4000` is unchanged).
2. In `docs/ops/ship-pipeline.md`, change "instead of 600 lines and 40 files" to "instead of 1,000 lines and 40 files".
3. In `tests/ship-policy.test.js`, in the test "sensitive paths, size, unknown author, fork and odd branch each need Igor", change the size case from `additions: 900` to `additions: 1100`. Add a test "routine size limit is exactly 1,000 changed lines, matching the CLAUDE.md split rule" that asserts `policy.autoMerge.maxChangedLines === 1000`, evaluates `file('scripts/a.js', { additions: 999 })` (the helper adds 1 deletion, so 1,000 changed lines) and expects `auto`, then `additions: 1000` (1,001 lines) and expects `human` with the reason "1001 changed lines (routine limit 1000)".
4. Verify: `node --test tests/ship-policy.test.js` passes (20 tests: main has 19; this change replaces the size case and adds one). Success check, 2026-12-04 to 2026-12-11: zero ship-gate review comments whose only needs-Igor reason is a size between 601 and 1,000 lines with 40 files or fewer, and zero reverts of PRs in that band.
5. Rollback: revert the squash commit. The revert edits `config/ship-policy.json`, which `config/design-review-policy.json` lists under `zeroThreshold.paths` (any edit, however small, needs a reviewed design), so the revert PR must link a design doc too.

<!-- design-review
verdict: GO
doc_sha256: 0bc9730f7874861c1a36dcb3a560539dde01382636fec06f2eb3f46d4cbd1019
author_run: session_01XTbxEYXSwhvkrG9rsULbb2
stamped_at: 2026-12-04T20:42:56Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-04-routine-size-limit-1000/comprehension.md
report_sha256 comprehension: cb56084e132c47dc6dc84dcc2bc3bc1fc580e3db1dcdafb0cb41430ec3db9ec5
review adversarial: docs/designs/reviews/2026-12-04-routine-size-limit-1000/adversarial.md
report_sha256 adversarial: 49f1159fa3707911053b0bc6bea3ea61d3694dcd3187b128561ae25c9bd9d9ac
review readiness: docs/designs/reviews/2026-12-04-routine-size-limit-1000/readiness.md
report_sha256 readiness: 5e23b9d991802fa029599684b2720b3e863c09d7537e82136eca6b3ebfbc1e62
-->
