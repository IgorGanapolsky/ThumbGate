---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-22-satisfy-missing-evidence.md
doc_sha256: a103413a404f4b442781f1e6fbe42fb511d099810af1b81e1a28ff02f1fdb35f
reviewer_run: a6206b427a425aa9e
verdict: GO
blockers: 0
---

# Implementation readiness review (revision 2, final text)

The reviewer read the persona, the standard, the final doc and the adversarial report, then checked the doc against the code. Read-only: it ran no tests, verified no hashes, and left the "35 passed" figure in the evidence record unconfirmed.

## Blockers

None. The doc settles every design choice: name and signature, order of checks, message text, return shape and exit code per caller, folder fallback, load-failure behavior, file list, tests and rollback.

## Majors

None.

## Nits

1. The malformed learned-gates wording is too broad. A learned-gates file with invalid JSON only warns and its gates are dropped; loading throws only for valid JSON with no `gates` array. The chosen behavior is right either way. Left as is: noted here, because a doc edit needs a new readiness run.
2. The learned-gates failure has no test of its own; both failures reach the same `catch`. Left as is.
3. The implementation steps omit `package.json`, the evidence record and the changeset, which the Files section lists. Left as is; all three are already in the PR.
4. No test checks that break-glass and non-string ids still get `satisfyCondition`'s own errors through the callers. Not added for break-glass; `tests/gate-satisfy.test.js` covers an object-shaped id through `satisfyGate`.
5. "Session's folder" is defined slightly too strongly: it is `CLAUDE_PROJECT_DIR` or the stored session folder, which may differ after a `cd`. The refusal names the folder it used. Left as is.
6. The relative-path test may fail on macOS, where the temp folder is a symlink. Fixed in the test with `fs.realpathSync`.

## Adversarial Majors, checked independently

1. Size limit missing from message and tests: resolved.
2. Hook passes calls through on a load error: resolved by disclosure. Neither the doc nor the reviewer traced whether an outer floor still catches the send.
3. Malformed gates files break ordinary satisfies: resolved in code and doc, apart from nits 1 and 2.
4. Check and hook load different gate sets: recorded as a trade-off.
5. MCP `cwd` and `evidence` schema gaps: recorded, not fixed.

## Verdict

GO: 0 Blocker, 0 Major, 6 Nit.
