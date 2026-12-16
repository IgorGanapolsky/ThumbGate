# Keep independent checks visible on a pull request

## Problem

On PR #6473 at f77206f8e, CI started a job named `test` at 05:38:14 UTC on December 16. It failed two documentation checks. The ship-gate workflow started another `test` at 05:38:33 and passed. The shared check summary used only the job name to identify a rerun, so the ownership report omitted the CI failure. A reviewer could mistake a passing subset for a complete test run.

## Plan

Keep one result per source on a single commit. Identify a source by the tuple of check name, kind (check run or commit status), workflow name and GitHub App slug. Use an empty string for absent workflow and app fields. A serialized tuple avoids collisions when a name contains punctuation. The GraphQL reader already maps the nested workflow name into the summary input. The GitHub CLI supplies a workflow name but may omit the app. Readers must inspect only the current head and keep incomplete responses visible.

A later result supersedes an earlier result only within that tuple. Use the first available timestamp from start, creation and completion. Missing or invalid timestamps count as zero. On a tie, retain the last entry, as before. Preserve the optional and self check exclusions. Keep existing required workflow checks, including rejection of commit statuses or a different workflow claiming an expected name. A skipped or neutral expected job still fails. A missing expected job stays pending.

The output still contains a state and two arrays of job names. Emit each name once. A failure takes precedence over a pending job of the same name. A passing job from a different source clears neither. This affects the ownership report and the shipping decision, with no change to approvals, required checks, hold labels, notifications or credentials.

## Alternatives

Keeping every historical failure blocks successful retries. Renaming one job would require coordinating unrelated workflows and leaves status collisions possible. Fetching a run identifier per check adds requests and would treat a legitimate rerun as a separate permanent failure. The available source fields distinguish both jobs observed here without adding network calls.

## Detailed implementation plan

1. Reproduce the failure with the two workflow names and both input orders. Add a status with the same name as a pending check. Verify the old implementation drops the independent result.
2. Group the current head's check records by source in the shared summary. Reduce each group to its latest record, then combine names using sets. Apply required workflow identity checks to all original records. Keep the public output shape and fail before reporting pending work.
3. Run `node --test tests/ship-policy.test.js tests/pr-ownership.test.js tests/ship.test.js tests/pr-discipline-gates.test.js`. Require the CI failure to survive the independent success and a later successful CI retry to clear it. Verify that a pending job survives an unrelated success and a failed job suppresses a duplicate pending name.
4. Compare the read-only ownership report with the individual GitHub checks on the same commit. Check that CI run 49728050560 stays visible as a failing test despite run 49728050586. If the head changes, use the recorded inputs in the regression test. Stop rollout if expected workflow checks regress. Revert the change as one unit if required. No data migration is involved.

## Accepted trade-offs

Workflows with identical display names, job names and app slugs can still collide. Missing metadata can also keep a stale failure visible if a retry reports more fields. A name alone does not prove the origin of a result. The existing workflow requirements remain in force. A timing job that exits successfully despite printing failures still needs separate log inspection. This change does not infer results from logs.

## Files

- `scripts/ship-policy.js` owns the shared check summary.
- `scripts/pr-ownership.js` reads GitHub and Entire evidence. `scripts/ship.js` consumes the summary during shipping. `scripts/pr-discipline-gates.js` tracks creation.
- `tests/ship-policy.test.js`, `tests/pr-ownership.test.js`, `tests/ship.test.js` and `tests/pr-discipline-gates.test.js` cover the summary and related ownership behavior.
- `package.json`, `.github/pull_request_template.md` and `docs/guides/anti-babysitting-gates.md` expose the ownership workflow.
- `docs/designs/2026-12-16-pr-check-identity.md` and the concepts brief and three review reports in `docs/designs/reviews/2026-12-16-pr-check-identity/` record the design.
