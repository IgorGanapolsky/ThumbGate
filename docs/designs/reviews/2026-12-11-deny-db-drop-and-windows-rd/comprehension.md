---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-11-deny-db-drop-and-windows-rd.md
doc_sha256: cfd6f6dadab32ad2f289e15f3b29e0cba4cc53805703512761723aa775d474d1
reviewer_run: aebbf4ed1815f9a4e
verdict: GO
blockers: 0
---

# Comprehension Goldfish review

The reviewer read the persona file and the design doc only. Verdict: GO, no Blockers.

## Findings (as reported)

1. Major. Problem, "eight destructive commands": the list gives five items, two of which hide several commands. Enumerate the eight and say which pass and which warn. Resolved: the doc now enumerates all eight with their 1.93.0 state.
2. Major. Missing patterns and undefined terms ("top-level home folder", "home variables", "similar clients", drive root, precedence between the warn and block gates). Resolved: the doc now defines them and states that block wins over warn.
3. Major. Exemption wording ("containing" test/tmp/temp/staging) is vague, and the "anchored at command start" claim conflicts with the separators. Resolved: the exemption is restated as a token match and the anchor claim is corrected; heredoc and `psql -f` gaps are listed under Risks and limits.
4. Major. The "why warn became silent" paragraph is confusing and undefined. Resolved: the paragraph now defines the db-write harness warning and says it is a separate defect, tracked as accepted.
5. Major. Floor ids refuse unblock, so a false positive has no override; the three id lists are unexplained. Resolved: the doc states the escape hatch (run it yourself in a terminal; test-name exemption) and why each list is needed.
6. Major. Undefined project terms and a garbled insertion point. Resolved: terms glossed, insertion point stated.
7. Minor. Counts do not reconcile (9 catastrophic, 6 legitimate, 8 failing files, 20-entry cap). Resolved: counts stated.
8. Major. Verification gaps (timing method, PowerShell and `del /s` non-goal, flag-order and quoting negatives). Resolved: non-goals and accepted limits recorded.
9. Nit. Alternatives wording. Resolved.
10. Nit. Status line and the warehouse test reconciliation. Resolved: the test now asserts the deny and the 8 unrelated failures are pre-existing on main.

Blockers: none. Verdict: GO
