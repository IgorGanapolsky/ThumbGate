---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-08-spend-checkpoint.md
doc_sha256: d5123d4c94660d4f18841f91cbf32e2c990b1c60861b685329029d6c9b4fe138
reviewer_run: a09ffd518ef2f44e9
verdict: GO
blockers: 0
---
Round 1 (reviewer ae575074345841b86, doc hash 3e1fb000...) said NO-GO. Blocker B1: no trust model, the agent could run resolve or edit the state file itself, and delete the file, change task ids or raise the threshold. Majors M1 to M9: fail-open on invalid input, unbounded Continue, no pre-check, casual concurrency, ambiguous state path, missing Goals and Risks, state-machine gaps, exit codes vs the hook convention, prototype pollution through task ids. The doc was rewritten: phase 1 is declared advisory and unwired with phase 2 gated on human-escalation, input throws, Continue buys a bounded extension under a hard ceiling, wouldExceed added, lock plus atomic write, Risks and Goals sections added, exit-code mapping, task-id validation.

Round 2 (this report, a fresh reviewer on the revised text, hash above): B1 resolved by honest descoping; M1, M2, M9 resolved; M3, M4, M5, M7, M8 partially resolved. No Blocker. New Majors, all text fixes:
- M-B: getRuntimeDir is per user and does not read THUMBGATE_FEEDBACK_DIR. Resolved in the final text: single user and machine stated, HOME is the test lever, lock path named.
- M-A: extra must be > 0, EXTRA_TOO_LARGE throws, budget must be below ceiling (BAD_LIMITS), stopped-task under-reporting documented. Resolved.
- M-C: the lock does not wait. Resolved: withStore retries 20 times at 50 ms, then exits 4; same-directory temp file, directory fsync, mode 0600.
- M-D: wouldExceed semantics defined for every state; the overshoot claim weakened to "only if the caller obeys".
- M-E: status and resolve now exit with the decision code; a code-to-exit mapping table added.
- M-F: success metric narrowed to the pure functions and exit codes.
- Nits N1 to N7: unwired source-scan test, deletion gap cross-reference, no pruning stated, invalid env test added.

Verdict: GO
