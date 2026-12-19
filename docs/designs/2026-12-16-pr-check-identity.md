# Keep independent checks visible on a pull request

## Problem

On PR #6473 at f77206f8e, CI started a job named `test` at 05:38:14 UTC on December 16. It failed two documentation checks. The ship-gate workflow started another `test` at 05:38:33 and passed. The shared check summary used only the job name to identify a rerun, so the ownership report omitted the CI failure. A reviewer could mistake a passing subset for a complete test run.

## Plan

Keep one result per source on a single commit. Identify a source by the tuple of check name, kind (check run or commit status), workflow name and GitHub App slug. Use an empty string for absent workflow and app fields. A serialized tuple avoids collisions when a name contains punctuation. The GraphQL reader already maps the nested workflow name into the summary input. The GitHub CLI supplies a workflow name but may omit the app. Only use the rollup if the returned commit ID equals the nonempty head ID. Withhold all checks, the Entire result and its Trail link on a mismatch. Report empty failure and pending arrays, a missing Entire result, and an incomplete row. Entire provides a review of the change and a list of findings linked to that commit.

Run `npm run --silent pr:ownership -- --entire` to inspect the JSON report. The ownership reader requests 100 checks, labels and review threads per PR. Extra pages of any of these collections set `incomplete` to true. Visible checks from the correct commit can still be listed, but partial data cannot establish success. Incomplete rows produce exit code 1 and require a fresh read before acting. The report does not query Entire for these rows.

A later result supersedes an earlier result only within that tuple. Use the first available timestamp from start, creation and completion. Missing or invalid timestamps count as zero. On a tie, retain the last entry, as before. Preserve the exclusions by job name from `config/ship-policy.json`. Optional checks such as CodeRabbit are advisory. Self checks such as the ship gate's merge job would wait on themselves. The report reads Entire Gates separately. Keep existing required workflow checks, including rejection of commit statuses or a different workflow claiming an expected name. A skipped or neutral expected job still fails. A missing expected job stays pending.

The output still contains a state and two arrays of job names. Emit each name once. A failure takes precedence over a pending job of the same name. A passing job from a different source clears neither. This affects the ownership report and the shipping decision, with no change to approvals, required checks, hold labels, notifications or credentials.

## Alternatives

Keeping every historical failure blocks successful retries. Renaming one job would require coordinating unrelated workflows and leaves status collisions possible. Fetching a run identifier per check adds requests and would treat a legitimate rerun as a separate permanent failure. The available source fields distinguish both jobs observed here without adding network calls.

## Detailed implementation plan

1. Reproduce the failure with the two workflow names and both input orders. Add a status with the same name as a pending check. Verify the old implementation drops the independent result. Vary only the app slug, then only the record kind, to test those fields separately. Give the reader a populated rollup from a different head and verify that it withholds stale results.
2. Group the current head's check records by source in the shared summary. Reduce each group to its latest record, then combine names using sets. Apply required workflow identity checks to all original records. Keep the public output shape and fail before reporting pending work.
3. Run `node --test tests/ship-policy.test.js tests/pr-ownership.test.js tests/ship.test.js tests/pr-discipline-gates.test.js`. Require the CI failure to survive the independent success and a later successful CI retry to clear it. Verify that a pending job survives an unrelated success and a failed job suppresses a duplicate pending name.
4. Compare the read-only ownership report with the individual GitHub checks on the same commit. Check that CI run 49728050560 stays visible as a failing test despite run 49728050586. If the head changes, use the recorded inputs in the regression test. Stop rollout if expected workflow checks regress. Revert the change as one unit if required. No data migration is involved.

## Accepted trade-offs

Workflows with identical display names, job names and app slugs can still collide. Missing metadata can also keep a stale failure visible if a retry reports more fields. In particular the CLI can omit app slugs, allowing a success from a different app to obscure a failure. These inputs cannot distinguish both apps. Use the summary only where source names distinguish the checks in question. If identities are ambiguous, inspect GitHub's underlying runs before shipping. Keep this limitation because changing the CLI data source and repository approval policy is a separate decision. A name alone does not prove the origin of a result. The existing workflow requirements remain in force. A timing job that exits successfully despite printing failures still needs separate log inspection. This change does not infer results from logs.

## Files

This revision changes four code and test files.

- `scripts/ship-policy.js` distinguishes independent check sources.
- `scripts/pr-ownership.js` withholds mismatched rollups.
- `tests/ship-policy.test.js` covers status, app and workflow identity.
- `tests/pr-ownership.test.js` covers retries and head mismatches.

The review records are part of this revision.

- `docs/designs/2026-12-16-pr-check-identity.md`
- `docs/designs/reviews/2026-12-16-pr-check-identity/concepts_brief.md`
- `docs/designs/reviews/2026-12-16-pr-check-identity/comprehension.md`
- `docs/designs/reviews/2026-12-16-pr-check-identity/adversarial.md`
- `docs/designs/reviews/2026-12-16-pr-check-identity/readiness.md`

Read-only references for this revision include `config/ship-policy.json` and the existing ownership work on this branch in `scripts/ship.js`, `scripts/pr-discipline-gates.js`, `tests/ship.test.js`, `tests/pr-discipline-gates.test.js`, `package.json`, `.github/pull_request_template.md` and `docs/guides/anti-babysitting-gates.md`.

<!-- design-review
verdict: GO
doc_sha256: ca039c312e87469c8deb655029adf4db183fd89042afe329332861b627792513
author_run: b48b8043-a8f0-40ee-8546-75220140ace0-20261216T051948Z
stamped_at: 2026-12-16T05:50:15Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-16-pr-check-identity/comprehension.md
report_sha256 comprehension: f2915c6ad4bdb009bcbabd5c8e63c2ce24bac037a1995abd5c57367ffdc67b44
review adversarial: docs/designs/reviews/2026-12-16-pr-check-identity/adversarial.md
report_sha256 adversarial: f234af7c4cada20c0f770d89a3bb515ccd41e392104364a3280c671ea126df20
review readiness: docs/designs/reviews/2026-12-16-pr-check-identity/readiness.md
report_sha256 readiness: 76efc7b87de5ebb89e2df83a6c6581c323557880a4a3deb82c66bf3cec36f7cf
-->
