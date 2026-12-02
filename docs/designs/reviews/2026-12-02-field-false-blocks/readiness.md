---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-02-field-false-blocks.md
doc_sha256: 9e7673709409d9af09e8a7678e0fe82ca39c1a2728fb92742a24a5cf7e691d10
reviewer_run: subagent:a82cd391c3bd04b3a
verdict: GO
blockers: 0
---

Round 2 (implementation readiness, fresh reviewer) on doc 9e767370. Round-1 Blocker B1 confirmed resolved in code and tested end to end through gate-check. Budget, git settings, cause text, advice, skip rule, kill pattern, test counts and changeset all matched the doc.

## Majors and resolutions
1. Comprehension record was stale: comprehension re-run on 9e767370 (GO).
2. New refusal for `~user`/glob folders not in Risks and its retry advice useless: literal-path advice for "folder missing", listed in Risks.
3. The shared-budget wiring in `scanStagedForCommit` had no test: a test now puts a slow fake `git` on PATH with a 1 s budget and asserts "budget used up" and a run near 1 s. Writing it found an unbudgeted git call (the allow-list root lookup, 5 s); it now goes through the budgeted `git()`.

## Nits
Full message quoted (and its prefix fixed); the cause names its folder; the resolved-path skip edge case in Risks; the environment-dependent timeout test now passes its own deadline; the budget regex accepts decimals.

# Round 1

Round 1 (implementation readiness, fresh reviewer) on doc 15e12ff3, with the code, both tests, the changeset and the secret-guard path in scripts/gates-engine.js. Pattern text, 20 s default, 50 s cap, fsmonitor and lock settings, cause format, advice by cause, the `[$~*?[{]` skip rule and the test counts all matched the doc. Every earlier Major was fixed and tested or listed in Risks.

## Blocker B1: the agent never sees the cause
`incompleteReason()` only fills `finding.reason`. The hook message is built by `buildSecretGuardResult`/`buildSecretRemediation` in gates-engine.js, which for any staged-commit finding says "This commit would add secret material ... Remove the value", so the cause and the retry advice never reach the agent, and the advice is wrong for an unfinished scan. No test drove an incomplete scan through the gate. Resolution: `buildSecretRemediation` now says "ThumbGate could not finish checking this commit for secrets, so it was not run: <reason>." (after the secret advice when a real secret was also found); gates-engine.js added to Plan and Files; a gate-check test with `git -C ~nobody-tg-5622/repo commit` asserts the cause, the retry advice and no "Remove the value".

## Major M1: review record stale
Comprehension covered the round-1 design. Resolution: comprehension and readiness re-run on the final doc.

## Nits
1. Test commands not concrete: exact `node --test` commands added. 2. Test compiled the pattern case-insensitive: now compiled like `compileGatePattern` (no flags), doc says case-sensitive. 3. `baseTree()` drops its cause: listed in Risks. 4. Old worst case undercounted: corrected (up to 6 calls per commit). 5. Budget cause prints the configured value: doc says so. 6. Out-of-range setting: doc says it falls back to 20 s or is cut to 50 s. 7. Rollback: notes the #5626 false block returns. The reviewer could not find the old refusal string because it is on `main`; the doc now says where it is.

Verdict: NO-GO
Blockers: 1
