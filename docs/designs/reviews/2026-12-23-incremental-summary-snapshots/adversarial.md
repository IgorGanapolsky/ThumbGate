---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-23-incremental-summary-snapshots.md
doc_sha256: bc1a4e49b0582cb71a75e24acf3596ffd7a59de4237a63f01b661cba5e19a5db
reviewer_run: aee1f42e6e9f41d1c
verdict: GO
blockers: 0
---

Reviewer answers to the four questions: no number changes (both the kept and the returned arrays are `slice()` copies; the scope is dropped in a `finally`; `getBillingSummariesLive` opens one scope per window); no stale read across calls or from an in-process write (every in-process ledger writer goes through `appendJsonlRecord` or `writeJsonlRecords`, both clear the scope); no in-place row mutation found on the summary path (a read of the code, not a proof); no in-process ledger writer inside a summary call (`repairGithubMarketplaceRevenueLedger` is not on that path).

Blockers: none.

## Major (as reported) and resolution

1. Cross-process writers not addressed: the claim "a stale number cannot look current" overstated it; the guarantee is a single snapshot at first read. Resolution: Plan now says exactly that.
2. Problem-to-fix link not shown (incident 503s vs 5 to 12.9 s samples). Resolution: added success criterion and the statement that the 12-23 cause is unproven.
3. Mutation and aliasing guard weaker than implied (`revenueEvidence` WeakMap keyed by row identity; output can alias one row twice; test cannot detect mutation). Resolution: comment added in code, recorded under Accepted trade-offs. Deep-freeze test not added (rows are internal to the summary); recorded as accepted.
4. Test does not prove the feature (would pass if sharing were a no-op; clear-on-write path untested; thin data). Resolution: added a `fs.readFileSync` spy asserting one funnel read when shared and more than one without. Clear-on-write test and richer fixtures recorded as accepted trade-offs.
5. Memory retention not covered. Resolution: added under Accepted trade-offs, peak RSS measured in verification.

## Nit (as reported) and resolution

- Read count inconsistent: doc now enumerates callers and notes the code comment's four reads and the revenue and newsletter double reads.
- File name and title: pointer line added.
- Env var needs a redeploy to change: added.
- Rejection attributed to "three fresh reviewers" without a link: the first design's reports are in the history of PR 6903; no link added.
- `shouldMergeLegacyBillingData()` is not in the share key: constant within a call, noted only.

VERDICT: GO
