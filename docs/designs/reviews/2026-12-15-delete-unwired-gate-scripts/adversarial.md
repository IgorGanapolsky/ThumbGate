---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-15-delete-unwired-gate-scripts.md
doc_sha256: 2830adb4d6c79f3deeb5be4de476fd51f5194ae078b7d8870998e4f31457a839
reviewer_run: a047fcc13f2becd5b
verdict: GO
blockers: 0
---

# Adversarial review (first draft)

The reviewer checked the reference claim with ripgrep over the whole tree: the two basenames appear only in the two files themselves and in `docs/designs/*.md`; no hook config, workflow, `package.json` field (`files` or `scripts`), adapter, plugin or test references them; no `require` is built from a variable; the only directory walk of `scripts/` is `tests/capability-wiring-ratchet.test.js:52-71`, which enforces `orphans.length <= MAX_ORPHANS`. No test counts files in `scripts/gates/`. Deleting the files cannot fail a test, hook, adapter or package check. Verdict: GO, no Blocker.

## Findings and resolution in the final text

- Major 1: the authority to override the audit's "decision for Igor" was thin. Resolved: the Problem links the owner request and states the basis for "dead"; Risks says the decision is reversible and goes into the report to the owner.
- Major 2: "no protection is lost" was asserted without checking overlap. Resolved: the Plan now notes that `config/risk-taxonomy.json` lists `secret-egress` and `deny-network-egress` gates, and AGENT-3890 records the uncovered part (a confirm prompt for repo files sent to a cloud tool).
- Nit 1: the ratchet claim was probably wrong, since a script counts as wired when its name appears in any tracked non-test file and the design docs name both. Resolved: the doc now says neither is a current orphan and that this is a deliberate departure from the audit's line to lower `MAX_ORPHANS`.
- Nit 2: the Linear issue and SHA did not exist. Resolved: AGENT-3890 exists and the SHA is on `origin/main`.
- Nit 3: no Goals section and no statement on folding into another PR. Accepted: "Not changed" covers the non-goals, and this is a separate PR on purpose because the earlier round-2 doc was already merged.
