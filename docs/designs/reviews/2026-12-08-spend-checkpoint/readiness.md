---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-08-spend-checkpoint.md
doc_sha256: b34e9ef12108e2f8a579a98a591d88fbf3485056d280e02bc49a0c166eaf4cec
reviewer_run: a5dd73aefd93e19b9
verdict: GO
blockers: 0
---
Final readiness pass (fourth fresh reviewer; earlier rounds are described below). Read the final text plus the adversarial report, and checked the doc against scripts/file-ledger-lock.js, scripts/feedback-paths.js and package.json test:ops.

Earlier rounds: round A found 5 Majors (CLI output and grammar, error-code list, storage signatures, test wiring, test mechanics) and was GO. Round B found one Blocker (resolve continue could save budget equal to ceiling, which would make the whole store fail its own shape check) plus Majors on sync vs async, io shape, unknown-task code, output on exit 3 and 5, and flag grammar; all were fixed in the text. Round C was GO with three Majors (test:ops lists differ, plan signatures vs contracts, unsafe-sum error codes); all three were fixed in the text. This report is the pass on the text with those fixes.

Adversarial report cross-check: every Blocker and Major it lists is resolved in the final text (trust model by descoping to advisory and unwired; input throws; bounded Continue under a hard ceiling; wouldExceed; lock with retry plus atomic write; per-user state path; Goals and Risks sections; state machine; exit-code mapping; task-id validation and null-prototype store).

Findings, no Blocker:
- Major 1: where the numeric check of --extra-cents runs relative to the unknown-task check in resolve. Resolution in implementation: parse-time checks cover only flag-set, duplicate-flag grammar and the --action value; the numeric check runs inside resolve after the unknown-task check; a missing or zero extra on continue is BAD_EXTRA.
- Nit 2 and 3: the Plan prose predates the Contracts section for newState's third argument (now) and BAD_EXTRA in the mapping; the Contracts section is authoritative.
- Nit 4: usage text is not pinned; tests assert only the fragment "advisory, not enforcement".
- Nit 5: the shape check admits states the API cannot produce (for example running with spent >= budget); reachable only by editing the file, consistent with advisory scope.
- Nit 6: the lock-held test removes its pre-created lock directory afterwards.
- Nit 7: withStore retries only on code THUMBGATE_LEDGER_BUSY and rethrows anything else at once.

Assessment: an engineer can implement scripts/spend-checkpoint.js and tests/spend-checkpoint.test.js from the doc without guessing on anything material.

Verdict: GO
