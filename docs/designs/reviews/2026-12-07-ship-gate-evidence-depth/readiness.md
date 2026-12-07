---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-07-ship-gate-evidence-depth.md
doc_sha256: b1c798a94cb7cc783ea5d4b661beda3cf50c9eec02b838c8928023d8cc3c7c8c
reviewer_run: a7d03ddaa5bcc1297
verdict: GO
blockers: 0
---

History: three readiness runs. Run a3315e1202b28ecec (revision 98388e59…) GO with five Majors (receipt wiring, fail-closed shape, comment placement, untestable main(), no phasing); run a070fc0c4e678bff2 (revision f94f2ca7…) GO with two Majors (truncation test needed an injectable `exists`, receipt behavior on null evidence) and six nits. All were fixed in the doc. This is the final run on the final text, by a new reviewer.

Verdict: GO, no Blocker and no Major. The reviewer confirmed the `buildEvaluation` truncation test can now pass (injectable `selectTests` and `exists`), the receipt's null-evidence text is stated, `evaluatePr` returns early for `hold` so enforce cannot change it, `reasons` is pushed before `hardBlock` so an owner-approved head still overrides it, `CONTRACT_PATHS` has no other user, the workflow reads only `verdict`, `tests` and `head_sha`, and step order matches `main()`.

## Nit (handled in implementation, not in the doc)

1. The receipt must force observe mode in the policy it passes (`evidence: { ...(loadPolicy().evidence || {}), mode: 'observe' }`) so it never shows the fail-closed value once the shipped policy is `enforce`. Implemented that way in `buildReceipt`; `classify` passes its policy through unchanged.
2. Phase 1 tests give `evidenceFor` a `selected` list with a basename matching `INTEGRATION_NAME` (for example `tests/e2e-x.test.js`).
3. A `buildReceipt` test with a throwing `exists` covers the null-evidence receipt path.
