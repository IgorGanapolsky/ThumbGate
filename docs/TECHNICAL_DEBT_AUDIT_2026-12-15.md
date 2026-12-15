# Technical debt audit — 2026-12-15

## Status

Partial audit completed. The local changes and targeted tests are available for review. Full operational reliability, live agent integration, and a passing full CI pipeline remain unverified.

## Scope and baseline

The baseline was commit `2a83779979f3465bb91163967b5d0c096092931b`. The inventory counted 4,222 tracked files, 819,078 text lines and 102 binary files. The scan checked tracked JavaScript and Python syntax, shell syntax, JSON, Python imports and relative Markdown links. It identified 39 possible broken Markdown links and 23 groups of identical Markdown files. Many duplicates are intentional distribution copies. Manual review focused on the findings and protected paths. A manual line-by-line review of every file has not been completed.

The working-tree inventory below includes new files and excludes ignored dependencies and binary contents from line totals.

| Measure | Before | After |
| --- | ---: | ---: |
| Files | 4,222 | 4,225 |
| Text lines | 819,078 | 819,432 |
| Binary files | 102 | 102 |

## Changes

- Corrected timezone handling and future-date decay in `scripts/train_from_feedback.py`, and restricted model writes to resolved allowed directories.
- Repaired 14 machine-specific Markdown links and removed unused Python imports.
- Preserved the feedback follow-up session for duplicate quick-feedback events in `src/api/server.js`.
- Added correspondence history checks to the inbox sentinel. Missing, stale, truncated or conflicting history holds outreach. Reviewed replies must match the reviewed text and latest inbound message. See [correspondence history checks](INBOX_CORRESPONDENCE_REVIEW.md) for the remaining transport integration.
- Fixed graph traversal so seeds remain at hop zero and exposed graph-linked results separately from the baseline ranking in `scripts/graphrag-retrieval.js`.
- Fixed package inclusion of the history distiller and temporary-directory resolution across macOS symlinks.
- Added regression tests for these changes and updated agent directives.

The audit fixed nine behavior findings across training, feedback, correspondence and graph retrieval, plus 14 machine-specific links and unused imports. An unreadable do-not-contact file now blocks classification and sending. Seven regression test cases were added across the Python, inbox and graph suites, with additional assertions in the API suite.

No files were deleted. No production RAG records were deleted or merged. Three lessons were recorded and retrieved in the local worktree memory. Production memory and external agent send paths were not modified.

## Verification

The baseline coverage run used the repository coverage arguments with concurrency increased from one to six and an isolated home directory. It reported 88.68% line coverage, 77.15% branch coverage and 90.06% function coverage, with 135 failures and 51 cancellations.

The last full coverage run reported 89.11% line coverage, 77.27% branch coverage and 90.54% function coverage. It ran 13,894 tests, with 13,809 passing, 70 failing, 13 skipped and 2 TODO. The run preceded the final package inclusion and temporary-directory fixes. Those fixes passed their targeted tests. Differences in environment and concurrency limit direct comparison with the baseline.

Targeted checks passed for inbox and outbound gates, graph retrieval, the API server, Python tests, RAG evaluation and pipeline tests, package closure, and excluded stores. The local agent health check reported healthy. The production dependency audit reported no vulnerabilities. The full suite remains failing. Failures include a sealed evaluation manifest mismatch and an orphan-script ratchet failure. Investigate these before changing sealed evidence or thresholds.

The [main-branch uptime run](https://github.com/IgorGanapolsky/ThumbGate/actions/runs/49644100837) passed at the baseline SHA. It does not establish full CI success for this worktree.

## Remaining work

- Resolve the full-suite failures and distinguish host setup, test isolation and product defects using clean, matched runs.
- Integrate a trusted provider history adapter and enforce the pre-send check in each live agent transport. Verify with a dry run before enabling automated sends.
- Verify that live agents retrieve and use scoped memory. Graph and RAG unit tests passed locally, but live agent adoption remains unverified.
- Review remaining link and duplicate candidates individually. Preserve intentional mirrored files and sealed evaluation data.
- Verify PR CI and monitoring on the proposed changes. A follow-up audit is scheduled for December 16.
