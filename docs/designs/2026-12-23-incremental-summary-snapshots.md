# Faster billing summary and live dashboard

Status: phase 0 shipped (1.105.0), phase 1 built; reviewed 2026-12-23 by three fresh reviewers (comprehension, adversarial, readiness). Verdict:
NO-GO for the snapshot idea as first written, GO for phases 0 and 1 below. Phase 2 needs its own design.

## Problem

`GET /v1/billing/summary` and the live dashboard each run in their own child process
(`scripts/billing-summary-worker.js`, `scripts/live-dashboard.js`, `scripts/child-job.js`). Each runner has its
own queue (one running job, two waiting). A finished billing summary is reused for 2 minutes; the dashboard is
not reused. On 2026-12-23 production logs showed dashboard jobs of 23.2 s, 23.8 s and 30.7 s between 6:19 and
6:24 PM ET, one billing summary call of 20.6 s (200) at 6:19 PM, and before the deploy six 503s after about
40 s on the billing route (3:17 to 4:09 PM ET). The web server stayed up; the answer was late or refused.

## What the code shows

- The two runners are separate: a billing call does not queue behind a dashboard job. Both children run at once
  and compete for CPU and disk. A billing 503 comes from billing's own 40 s wait or its queue limit.
- Stripe time is bounded: reconciliation 3.5 s, session-depth lookup a 6 s deadline of its own
  (`scripts/billing.js`). So a 20 s billing summary is mostly local work: `getBillingSummary` reads the funnel
  ledger more than once, plus the telemetry, revenue and other ledgers. Not yet measured per part.
- The dashboard child waits at most 8 s for Stripe, so more than 15 s of its 23 s is local parsing in
  `scripts/dashboard.js`, which the file's own header says parses the logs several times.

## Production sample (2026-12-26 to 2026-12-28, 30 slow-summary log lines)

Stripe reconcile 180 to 290 ms and Stripe session depth done at about 1.4 to 1.6 s on every line, so Stripe is not the cause. Local ledgers took 3.8 to 7.5 s on a warm process and 8.6 to 12.9 s on the first summary after a deploy (total 5 to 12 s, never the 20 s seen on 2026-12-23 before the dashboard work moved to a child). Local ledgers are 75 to 90 percent of every slow summary, so by the decision rule below phase 1 applies and phase 2 does not yet.

A 150,000-row local funnel ledger (30 MB) reproduced it: the summary read the funnel ledger about 2.5 times and called sanitizeMetadata per row, 3.6 s in all.

## Plan

Phase 0 (in this PR, done): `getBillingSummariesLive` logs one line when a summary takes 2 s or more, split into
Stripe reconcile, Stripe session depth and local ledgers. Decision rule: if local ledgers are over half of a
slow summary, phase 1 and 2 apply; if Stripe is, bound Stripe and stop.

Phase 1 (code, built in this PR): read each ledger once per job and share the rows between the summary and the dashboard
sections that need them, with no change to any number. Proof: for fixture ledgers the new output deep-equals
the old `getBillingSummary` and `generateDashboard` output (tests/billing.test.js is the oracle). Add the same
phase log line to the dashboard job. Flag `THUMBGATE_SUMMARY_SHARED_READ=0|1`, default on after the proof,
rollback by setting it to 0.

Phase 2 (only if phase 1 leaves local time over 5 s): incremental state on the volume. Not designed here. The
reviews list what it must answer first:
- Totals are not additive: refunds change earlier orders, first and last paid dates, distinct customer sets,
  keyed merges, and rows are deduped across the primary and legacy ledger files. State must be per key.
- Windows move: "today" resets at local midnight and rolling windows lose days. Needs per-day buckets keyed by
  time zone, or a rebuild at each local date change; an explicit `now` bypasses snapshots.
- Ledgers are not append-only (`writeJsonlRecords` rewrites in place); offsets need a rewrite check and a
  generation counter; stop at the last newline; atomic write by temp file and rename; schema version.
- Freshness: compare file size against stored offsets on every request instead of relying on webhooks;
  `computedAt` and `ageSeconds` on every response; a stale snapshot is never shown as current; one status that
  combines `stale` with the existing partial-Stripe flag; a failed recompute keeps the 503 unless the contract
  change is agreed.
- A feature flag, a drift check that runs off the request path and fails closed, a single-writer rule, and the
  full test list from the readiness review.

## Alternatives considered

- Raise the 40 s wait: hides the delay.
- Serve the last summary while recomputing, or raise the 2 minute reuse: cheap, but shows older numbers; only
  with an age label.
- SQLite ledgers: larger migration.

## Risks

- Phase 1 changes a shared read path for billing numbers: guarded by the equivalence tests and the flag.
- Stale numbers looking current: nothing in phases 0 and 1 caches across requests, so none.

## Files

Phase 0: `scripts/billing.js`, `tests/billing.test.js`. Phase 1: `scripts/billing.js`, `scripts/dashboard.js`,
`scripts/live-dashboard.js`, tests. Phase 2: not decided.
