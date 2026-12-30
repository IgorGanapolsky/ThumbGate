---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-23-incremental-summary-snapshots.md
doc_sha256: bc1a4e49b0582cb71a75e24acf3596ffd7a59de4237a63f01b661cba5e19a5db
reviewer_run: a6a39d45571d98156
verdict: GO
blockers: 0
---

Reviewer paraphrase: a narrow performance fix for `getBillingSummary`. One summary reads the funnel ledger about 2.5 times because several paths call `loadFunnelLedger`; a per-call scope `withSharedLedgerReads` keeps the first read of each ledger, drops it in a `finally`, clears on writes, and can be disabled with `THUMBGATE_SUMMARY_SHARED_READ=0`. Expected gain about 40 percent of local time (3.6 s to 2.1 s). Stored snapshots (phase 2) are not built.

## Findings (as reported)

1. Major. Problem and fix not connected: evidence is 30 lines at 5 to 12 s, far under the 40 s wait; the doc does not say whether the change should stop the 503s or only cut latency, nor whether the 12-23 incident is covered. Resolution: doc now states this is a latency reduction, the 12-23 cause is unproven, and gives a success criterion (local ledgers down by about a third, no billing 503 in the following week).
2. Major. Re-entrant scope semantics ambiguous (who closes the scope). Resolution: the call that opens the scope is the only one that closes it.
3. Major. Terms undefined (funnel ledger, Stripe reconcile, session depth, windows, 2-minute reuse, runners, `sanitizeMetadata`, "one more path"). Resolution: added a Terms section and named the callers.
4. Major. The 40 percent gain is not reasoned through. Resolution: the doc keeps the measured 3.6 s to 2.1 s and says the per-row `sanitizeMetadata` work remains; verification compares production lines after release.
5. Major. Title and filename do not match the content. Resolution: a line at the top says the file name is kept from the rejected first design.
6. Nit. Synchronous claim not shown. Accepted: `getBillingSummary` is a plain sync function (no `await` in it).
7. Nit. The 9 baseline failures are not named. Accepted: they are the failures `node --test tests/billing.test.js` also reports on main.
8. Nit. Memory cost not mentioned. Resolution: added under Accepted trade-offs with measurement step.
9. Nit. The equivalence test is small. Resolution: a read-count spy was added; remaining limit recorded.
10. Nit. Where the env variable is set. Resolution: Railway service variables, redeploy needed.

VERDICT: GO
