---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-07-ship-gate-evidence-depth.md
doc_sha256: 97360aaca733c7db22e00e8a2cf1c4bdeebd7d1b20967794276d9c4c9d69e928
reviewer_run: aab82c47f7d3cff91
verdict: NO-GO
blockers: 1
---

Verdict: NO-GO on this revision, resolved in the next revision (a new reviewer must re-check).

## Blocker

1. Enforce mode can undo an owner approval: applyEvidence runs after evaluatePr's ownerApprovedHead override and would flip auto back to human. **Resolved:** the evidence hold becomes a normal reason inside evaluatePr, before the owner-approval override, so an owner approval of the head overrides it like every other reason. Test added.

## Major

2. Deleted and renamed contract files are invisible because evidenceFor used only non-removed files. **Resolved:** contract uses every filename plus previous_filename; selectTests keeps using present files. Test added.
3. Depth used the truncated list, and a PR can add an empty integration-named test to raise its own depth. **Resolved:** depth uses the untruncated list, and a test counts only if the file exists on the checked-out base (the gate runs from main). Residual limit (editing an existing integration test) is recorded under Accepted trade-offs.
4. A malformed evidence block could crash the gate even in observe mode. **Resolved:** only the exact string enforce enables a hold, contractPaths is coerced to strings, and the whole computation is wrapped so a failure skips the line with a warning. Tests added.
5. No way to measure the observe week and no flip threshold. **Resolved:** the line carries a "would hold in enforce" marker, evidence fields go to the JSON output and GITHUB_OUTPUT, and a flip threshold is defined.
6. The classifier is not actually shared. **Resolved:** one evidenceFor and INTEGRATION_NAME in ship-policy.js; pr-receipt calls it; the constant copy is deleted.

## Nit

7 baseline test also targeted by the change is excluded (under-counts): recorded as accepted. 8 match the basename, not the path: fixed. 9 adapters/** includes docs: narrowed to adapters/**/*.js and adapters/**/*.json. 10 baseline printed: done. 11 housekeeping and test list: done.
