# Faster billing summary: read each ledger once per summary

Status: phase 0 (timing log) shipped in 1.105.0. This revision designs phase 1, built in the same change. Phase 2 (stored incremental state) is out of scope and is not built.

## Problem

`GET /v1/billing/summary` and the live dashboard call `getBillingSummary` in `scripts/billing.js`, each inside its own child process (`scripts/billing-summary-worker.js`, `scripts/live-dashboard.js`, `scripts/child-job.js`). A billing call waits at most 40 s and gets a 503 after that. On 2026-12-23 six calls got 503 and one 200 took 20.6 s.

Phase 0 added one log line (`[billing-summary] slow: ...`) that splits a slow summary into Stripe reconcile, Stripe session depth and local ledgers. Thirty lines from 2026-12-26 to 2026-12-28 on production show: Stripe reconcile 180 to 290 ms, Stripe session depth done at about 1.4 to 1.6 s on every line, local ledgers 3.8 to 7.5 s on a warm process and 8.6 to 12.9 s on the first summary after a deploy, total 5 to 12 s. Local ledgers are 75 to 90 percent of every slow summary. Stripe is bounded and is not the cause. The dashboard job (26 to 30 s of work in the child) calls the same summary and does more local parsing of its own; this change does not touch `scripts/dashboard.js`.

A local reproduction with a 150,000-row, 30 MB funnel ledger gave a 3.6 s summary. A CPU profile showed the funnel ledger is read and parsed about 2.5 times per summary (`loadFunnelLedger` is called from `getBusinessAnalytics`, `loadResolvedRevenueEvents`, `getFunnelAnalytics` and one more path), each read doing `readFileSync`, `JSON.parse` per line and a `JSON.stringify` per row to dedupe across the primary and legacy files (`loadJsonlRecords`).

## What the earlier review found

Three fresh reviewers rejected the first design (stored per-window snapshots with ledger byte offsets): totals are not additive (refunds change earlier orders, first and last paid, distinct customer sets, dedupe across the legacy and primary ledger files); ledgers are rewritten in place by `writeJsonlRecords`; windows such as today and 7d move with time; and billing and the dashboard run in separate runners, so the 503s were not caused by queueing behind the dashboard. That design is dropped for now.

## Plan

Share ledger reads inside one summary call, and nothing more.

- `getBillingSummary` becomes a thin wrapper that runs `computeBillingSummary` (the old body, unchanged) inside `withSharedLedgerReads`.
- Inside that scope, `loadJsonlRecords` keeps the result of the first read of each ledger (keyed by primary path plus legacy path) and returns a shallow copy of the kept array to later callers in the same call. Row objects are shared.
- The scope exists only for the duration of one synchronous `getBillingSummary` call and is dropped in a `finally`. Nothing is kept between calls, so a payment appended a moment later is always seen by the next summary, and a stale number cannot look current.
- `appendJsonlRecord` and `writeJsonlRecords` clear the kept reads, so a read after a write inside the same call sees the write.
- `THUMBGATE_SUMMARY_SHARED_READ=0` turns it off (default on). Rollback is that variable.
- A call made while a scope is open (re-entrant) joins the open scope. `getBillingSummary` is synchronous, so two summaries cannot interleave inside one process, and each child process has its own scope.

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

## Detailed Implementation Plan

1. `scripts/billing.js`: add `sharedLedgerReads` and `withSharedLedgerReads`, split `loadJsonlRecords` into the scope-aware wrapper and `readJsonlRecords` (the old body), add the clear call at the top of `appendJsonlRecord` and `writeJsonlRecords`, rename the old `getBillingSummary` body to `computeBillingSummary`, and add the wrapper.
2. `tests/billing.test.js`: one test that appends funnel rows to a temp ledger, computes a summary with `THUMBGATE_SUMMARY_SHARED_READ=0` and with it on and asserts equal output apart from `generatedAt`, then appends one more row and asserts the next summary changed.
3. `.changeset/billing-summary-shared-ledger-read.md`: patch note.
4. Verify with `node --test tests/billing.test.js tests/billing-summary-worker.test.js tests/live-dashboard-worker.test.js tests/owner-money-stripe.test.js tests/funnel-invariants.test.js`. `tests/billing.test.js` has 9 failures that also fail on main; that list must be unchanged. Re-run the local 150,000-row reproduction for the timing.
5. After release, read the `[billing-summary] slow:` lines for a day and compare local ledgers against the 3.8 to 7.5 s warm and 8.6 to 12.9 s cold baseline above.

## Files

- `scripts/billing.js`
- `tests/billing.test.js`
- `.changeset/billing-summary-shared-ledger-read.md`
- `docs/designs/2026-12-23-incremental-summary-snapshots.md`
