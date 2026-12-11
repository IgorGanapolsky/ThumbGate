---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-11-deny-db-drop-and-windows-rd.md
doc_sha256: cfd6f6dadab32ad2f289e15f3b29e0cba4cc53805703512761723aa775d474d1
reviewer_run: a8ff63bc634320f3d
verdict: GO
blockers: 0
---

# Adversarial design review

The reviewer read the doc and the linked code; it could not execute code, so regex findings come from reading the patterns. Verdict: GO, no Blockers.

## Major (as reported) and resolution

1. No Risks and limits section. Resolved: added.
2. The test-name exemption is a token match, so `DROP DATABASE prod_test` and `prod_staging` pass. Resolved as an accepted trade-off, identical to the existing `db-drop-table-production` exemption; restated accurately in the doc.
3. Command-position anchor misses path-prefixed clients, `sudo -u`, docker/kubectl/ssh wrappers, piped or file SQL, `dropdb`, `mysqladmin drop`, mongosh `dropDatabase`. Resolved as accepted limits and non-goals, listed in the doc.
4. Quoted `;` or heredoc lines can false-positive on a floor gate. Resolved as an accepted limit with the workaround (run it in a terminal; reword the line).
5. `windows-rd-home-or-root` bypasses: spaces in a quoted path, forward slashes, `/s/q`, MSYS `cmd //c`, compound commands, multiple targets, `\`, PowerShell and `del /s`. Resolved as accepted limits; the gate catches the common forms, the warn gate still fires on every `rd /s`.
6. A non-unblockable floor blocks `DROP DATABASE myapp_dev`. Resolved: recorded as an accepted trade-off for parity with DROP TABLE; the escape is a name with test, tmp, temp or staging, or running it in a terminal.

## Nits (as reported)

7. Prefix group is ambiguous, worst case quadratic. Accepted; measured 0 to 2 ms on 20,000-token inputs.
8. Warn gate lacks a boundary after `rd`. Accepted, warn only.
9. Corpus is thin. Partly resolved in the doc; more cases are follow-up.
10. Smaller doc gaps. Resolved.

Blockers: none. Verdict: GO
