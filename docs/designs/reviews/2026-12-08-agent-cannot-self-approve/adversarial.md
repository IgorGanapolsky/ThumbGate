---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-08-agent-cannot-self-approve.md
doc_sha256: 8a027dc6efce2ba590256641fc0e30558bc537d59ca82f4bc55aa2f16a7a3ddf
reviewer_run: a62ac6da644572f29
verdict: GO
blockers: 0
---

Sixth adversarial round. Earlier rounds returned NO-GO with real findings that were fixed in the code and the doc: a deny-list of globs was bypassable (replaced by provenance), `satisfy_gate` could set the break-glass condition (now throws), a non-string `gateId` on the REST satisfy route (now rejected, id trimmed and case-folded), the settings `env` block could plant a prompt variable that minted a person grant (the hook now reads only the stdin payload), one person grant covered a whole Bash command (Bash no longer short-circuits on grants), and export tools could overwrite learned-rule files (output paths are now checked). The remaining gaps the reviewers found around the wider floor are listed in the doc's Risks as known adjacent gaps and follow-ups.

This round's reviewer scope: Blockers are only a way through the supported routes or the person-grant path to lift the floor, or a statement false against the code. Verdict on that scope: no Blockers.

## Verified against the code

Agent grants are forced to source agent (source is applied last); the floor filter rejects sourceless legacy entries; the only other writers of grants are the prompt hook (person) and break glass; the break-glass condition is guarded in every caller of `satisfyCondition`; the four self-protect gates are in the never-unblockable set; export output paths are rejected when they match the floor patterns; Plan steps 1 to 9 match the code.

## Major

1. The Bash regression test only exercises the fix when `extractAffectedFiles` finds a repo root (a git checkout, as in CI). Accepted: the control is correct in code and the test is valid where CI runs.
2. The test summary overstated break glass. Resolved in the test file: break glass now also asserts that gate config stays refused after break glass.

## Nit

Unused raw imports of `approveProtectedAction` in both servers; `satisfyGate` in `scripts/gate-satisfy.js` forwards `options.source`; the Problem section says Bash affected files come "only" from git commands; unlinked PR reference; the negative env-prompt test could also assert the prompt guard did not short-circuit. Accepted as follow-ups.
