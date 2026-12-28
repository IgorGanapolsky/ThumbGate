# Faster billing summary: read each ledger once per summary

The file name is kept from the first design (stored snapshots), which was rejected; the title says what this change is.

Status: phase 0 (timing log) shipped in 1.105.0. This revision designs phase 1, built in the same change. Phase 2 (stored incremental state) is out of scope and is not built.

## Terms

- Ledger: an append-only JSON-lines file under the feedback directory (funnel events, revenue events, newsletter subscribers, trial emails). Funnel and revenue ledgers each have a primary file and an older legacy file that are read together.
- Summary: the object `getBillingSummary` returns for one analytics window (lifetime, today, 7d, 30d, 90d, in a time zone). The 2-minute reuse is the worker's result cache in `billing-summary-worker.js`; it is unchanged.
- Stripe reconcile and Stripe session depth: two Stripe reads started by `getBillingSummariesLive` alongside the local work; they are time-bounded and unchanged.

## Problem

`GET /v1/billing/summary` and the live dashboard call `getBillingSummary` in `scripts/billing.js`, each inside its own child process (`scripts/billing-summary-worker.js`, `scripts/live-dashboard.js`, `scripts/child-job.js`). A billing call waits at most 40 s and gets a 503 after that. On 2026-12-23 six calls got 503 and one 200 took 20.6 s.

Phase 0 added one log line (`[billing-summary] slow: ...`) that splits a slow summary into Stripe reconcile, Stripe session depth and local ledgers. Thirty lines from 2026-12-26 to 2026-12-28 on production show: Stripe reconcile 180 to 290 ms, Stripe session depth done at about 1.4 to 1.6 s on every line, local ledgers 3.8 to 7.5 s on a warm process and 8.6 to 12.9 s on the first summary after a deploy, total 5 to 12 s. Local ledgers are 75 to 90 percent of every slow summary. Stripe is bounded and is not the cause. What this does not explain: the 20.6 s call and the six 503s of 2026-12-23 happened before the dashboard moved into a child process and before this log existed, so their exact cause is unproven; none of the 30 sampled summaries came near the 40 s wait. This change is a latency reduction of the dominant measured cost, not a proven fix for those 503s. The dashboard job (26 to 30 s of work in the child) calls the same summary and does more local parsing of its own; this change does not touch `scripts/dashboard.js`.

Success criterion: after release, the local-ledgers figure on the `[billing-summary] slow:` line falls by about a third (warm 3.8 to 7.5 s now), and no billing 503 appears in the production http log over the following week. If 503s continue, the cause is elsewhere and this note gets a follow-up.

A local reproduction with a 150,000-row, 30 MB funnel ledger gave a 3.6 s summary. A CPU profile showed the funnel ledger is read and parsed about 2.5 times per summary on the profiled path (`loadFunnelLedger` is called from `getBusinessAnalytics`, `loadResolvedRevenueEvents` and `getFunnelAnalytics`, and the code comment counts four reads in the worst case); the revenue and newsletter ledgers are read twice, each read doing `readFileSync`, `JSON.parse` per line and a `JSON.stringify` per row to dedupe across the primary and legacy files (`loadJsonlRecords`).

## What the earlier review found

Three fresh reviewers rejected the first design (stored per-window snapshots with ledger byte offsets): totals are not additive (refunds change earlier orders, first and last paid, distinct customer sets, dedupe across the legacy and primary ledger files); ledgers are rewritten in place by `writeJsonlRecords`; windows such as today and 7d move with time; and billing and the dashboard run in separate runners, so the 503s were not caused by queueing behind the dashboard. That design is dropped for now.

## Plan

Share ledger reads inside one summary call, and nothing more.

- `getBillingSummary` becomes a thin wrapper that runs `computeBillingSummary` (the old body, unchanged) inside `withSharedLedgerReads`.
- Inside that scope, `loadJsonlRecords` keeps the result of the first read of each ledger (keyed by primary path plus legacy path) and returns a shallow copy of the kept array to later callers in the same call. Row objects are shared.
- The scope exists only for the duration of one synchronous `getBillingSummary` call and is dropped in a `finally`. Nothing is kept between calls, so a payment appended after one summary finishes is seen by the next one. Within one call the summary is a single snapshot taken at each ledger's first read, up to a few seconds old at the end of the call; a row appended by another process (the API server or a webhook writes the same files while the child computes) after that first read is not seen until the next call. The old code, which re-read the file between phases, could mix two moments in one summary; the new one cannot.
- `appendJsonlRecord` and `writeJsonlRecords` clear the kept reads, so a read after a write inside the same call sees the write.
- `THUMBGATE_SUMMARY_SHARED_READ=0` turns it off (default on). Rollback is that variable.
- The call that opens a scope is the only one that closes it; a call made while a scope is open (re-entrant) joins it and leaves it open. `getBillingSummary` is synchronous, so two summaries cannot interleave inside one process, and each child process has its own scope.

Not in this change: reading the ledger file less, stored state, any change to which rows count, the dashboard's own parsing, Stripe calls.

## Alternatives

- Stored per-window snapshots with byte offsets: rejected by review. Revisit only if shared reads leave local time above 5 s on the production log line.
- A cache across calls, such as raising the 2-minute reuse: shows older numbers; would need an age label on every response.
- A stat-validated cache of parsed ledgers across calls: shares row objects across summaries, so one caller that mutates a row would corrupt later summaries.
- Sharing across the windows of one `getBillingSummariesLive`: gains more but keeps a scope open across awaits, which is where interleaving begins.

## Risks

- A caller that mutates a row object would change what a later reader in the same summary sees. Mitigation: the equivalence test compares full output with and without sharing, and the existing billing, worker, dashboard and funnel tests run unchanged. The reading code is not known to mutate rows; the equivalence run checks this, it does not prove it.
- A ledger written by a path other than `appendJsonlRecord` and `writeJsonlRecords` (a direct `fs` write) would not clear the kept reads. No such write happens inside one synchronous summary, and the scope is gone before the next summary starts.
- The gain is about 40 percent of local time on the local reproduction (3.6 s to 2.1 s), not the full 75 to 90 percent; the per-row `sanitizeMetadata` work stays. If the production line still shows more than 5 s of local ledgers after release, the next step is a measured change to that per-row work, or phase 2 with its own design.

## Accepted trade-offs

- Memory: the kept parsed rows of a ledger live to the end of the call instead of being released between reads. For the 150,000-row reproduction that is tens to a few hundred MB more at peak, inside the 3072 MB child heap; peak RSS is measured in verification step 4.
- Row identity is stable inside a summary. `revenueEvidence` in `scripts/billing.js` is a WeakMap keyed by row object; today only freshly spread objects are keys, so there is no cross-contamination, and a future `retainRevenueEvidence(loadedRow, ...)` would have to copy first. A comment next to `withSharedLedgerReads` says so.
- The scope-clears-on-write path (`appendJsonlRecord`, `writeJsonlRecords` inside a scope) has no automated test, because nothing on the summary path writes a ledger; it is a guard for later callers such as `repairGithubMarketplaceRevenueLedger`, which must not run inside a scope.
- Rollback via `THUMBGATE_SUMMARY_SHARED_READ=0` is read on each call but is set in the Railway service variables, so changing it takes a redeploy.
- No automated proof that no code mutates a loaded row: the grep and the equivalence test (output identical with sharing on and off) are the evidence.

## Detailed Implementation Plan

1. `scripts/billing.js`: add `sharedLedgerReads` and `withSharedLedgerReads`, split `loadJsonlRecords` into the scope-aware wrapper and `readJsonlRecords` (the old body), add the clear call at the top of `appendJsonlRecord` and `writeJsonlRecords`, rename the old `getBillingSummary` body to `computeBillingSummary`, and add the wrapper.
2. `tests/billing.test.js`: one test that appends funnel rows to a temp ledger, computes a summary with `THUMBGATE_SUMMARY_SHARED_READ=0` and with it on and asserts equal output apart from `generatedAt`, appends one more row and asserts the next summary changed, and spies on `fs.readFileSync` to assert the funnel ledger is read exactly once per shared summary and more than once without sharing.
3. `.changeset/billing-summary-shared-ledger-read.md`: patch note.
4. Verify with `node --test tests/billing.test.js tests/billing-summary-worker.test.js tests/live-dashboard-worker.test.js tests/owner-money-stripe.test.js tests/funnel-invariants.test.js`. `tests/billing.test.js` has 9 failures that also fail on main; that list must be unchanged. Re-run the local 150,000-row reproduction for the timing and note peak RSS with and without sharing.
5. After release, read the `[billing-summary] slow:` lines for a day and compare local ledgers against the 3.8 to 7.5 s warm and 8.6 to 12.9 s cold baseline above.

## Files

- `scripts/billing.js`
- `tests/billing.test.js`
- `.changeset/billing-summary-shared-ledger-read.md`
- `docs/designs/2026-12-23-incremental-summary-snapshots.md`

<!-- design-review
verdict: GO
doc_sha256: 3fbf64f4466429d37cc32bc732840391e6b296435f2a62234a924a4689c9b8ed
author_run: session_01XTbxEZXrHC5MbFjZQFTHyH
stamped_at: 2026-12-28T17:07:55Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-23-incremental-summary-snapshots/comprehension.md
report_sha256 comprehension: e104a5e0185dcc3e1e8eac83f8019c6d61bf067bf0869839453b7e815f6afb22
review adversarial: docs/designs/reviews/2026-12-23-incremental-summary-snapshots/adversarial.md
report_sha256 adversarial: 93712baeab800027d2d8867eef314d3e14a4b08c9b51e352a2f468c58c4a32b2
review readiness: docs/designs/reviews/2026-12-23-incremental-summary-snapshots/readiness.md
report_sha256 readiness: fc38bfae7aaa5a4ec92d67fd6d4fd7e0b8645385dd1dceb5f7e5670aa00cabed
-->
