---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-07-ship-gate-evidence-depth.md
doc_sha256: 222aa66c3bdfbbeef13165a17186dd789dffe54153795c7bc916a71fed1d9abc
reviewer_run: add73073ff9cba025
verdict: GO
blockers: 0
---

History: a first adversarial review (reviewer run aab82c47f7d3cff91, revision 97360aac…) returned NO-GO with one Blocker (enforce undoing an owner approval) and five Majors. The revision resolved them; this is the fresh re-review of revision 222aa66c… by a new reviewer run.

Verdict: GO, no Blocker. All six earlier findings verified resolved against the code (evidence reason lands in `reasons` before the owner-approval override and `hold` returns come earlier; `previous_filename` covered; no import cycle).

## Major (all resolved in the final text)

1. The receipt called `selectTests(changed, policy, { maxSelectedTests: Infinity })`, but the cap is read from `policy`, so the receipt would still truncate at 60. **Resolved:** `{ ...policy, maxSelectedTests: Infinity }`.
2. "pr-receipt tests keep passing" and "output unchanged" were false: `classify` deleted, fixtures use tests that do not exist on disk, adapter docs and `tests/e2e/` behavior change, counts need lists. **Resolved:** thin delegating `classify`, `buildReceipt` takes optional `exists` defaulting to always-true, `evidenceFor` returns arrays plus `unit`/`integration`, the two text changes are stated as intended.
3. Enforce failed open when the computation threw. **Resolved:** in enforce an error fails closed with reason `Evidence depth could not be computed.`; observe stays null; test added.
4. Existence-on-base only blocks new empty tests; an existing integration test can be touched with a comment; local receipt differs from the gate. **Resolved:** stated plainly under Accepted trade-offs (enforce is advisory against an adversarial author; flip threshold measures false holds), receipt line says "on this branch", verify step notes local runs are indicative.

## Nit (resolved)

5 null evidence and GITHUB_OUTPUT: empty strings. 6 counts and the baseline overlap: stated. 7 wording "before const hardBlock": fixed. 8 `extras = {}` and a test for three-argument callers: added. 9 local verify is indicative: noted. 10 `head_sha` output: added.
