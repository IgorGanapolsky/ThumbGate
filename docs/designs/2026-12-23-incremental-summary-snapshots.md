# Incremental summary snapshots for the billing summary and the live dashboard

Status: proposal (design only, no code). Date: 2026-12-23.

## Problem

`GET /v1/billing/summary` and the live dashboard each run in a child process, one job at a time
(`scripts/billing-summary-worker.js`, `scripts/live-dashboard.js`, `scripts/child-job.js`). A finished
summary is reused for 2 minutes. Every recompute re-reads the whole telemetry and funnel ledgers, which
takes 20 to 30 seconds of child work on thumbgate.ai, more on a cold disk right after a deploy.

Evidence, Railway logs 2026-12-23: dashboard jobs of 23.2 s, 23.8 s and 30.7 s between 6:19 and 6:24 PM ET
on the new build; one billing summary call took 20.6 s (200) at 6:19 PM; before the deploy the same route
returned 503 after 40 s, six times between 3:17 and 4:09 PM ET. A call that queues behind a 23 s dashboard
job passes the 40 s wait and is refused as busy. The web server stays up; the answer is late or missing.

## What is proven and what is not

Proven: the dashboard job spends more than 15 s of its 23 s in local work (its Stripe wait is capped at 8 s in
the child), and `scripts/dashboard.js` parses the logs several times. Not proven: where the billing summary
spends its 20 s. It does local ledger work (`getBillingSummary`), but it also reads Stripe: a reconciliation
capped at 3.5 s and a checkout-session depth lookup that is awaited to the end and is not bounded by that cap.

Step 0, shipped first in this PR: `getBillingSummariesLive` logs one line when a summary takes 2 s or more,
split into Stripe reconcile, Stripe session depth and local ledgers. One production sample then says which
part of the plan below is needed. If the time is in the Stripe depth lookup, the fix is a bound on it, not a
snapshot.

## Plan

1. Keep a snapshot per window on the volume: the computed totals, the byte offset reached in each ledger
   file, and the time it was computed.
2. A recompute reads only what was appended after the stored offsets and adds it to the snapshot. A ledger
   that shrank or was rewritten (offset beyond its size, or a changed first-line hash) falls back to a full
   read and replaces the snapshot.
3. Jobs still run one at a time, but a job now takes about a second, so the queue stays short.
4. Every response carries `computedAt` and `ageSeconds` from the snapshot. A summary is never shown without
   its age. The dashboard shows the same age next to its numbers.
5. A payment, refund or subscription webhook marks the affected windows stale. The next request recomputes
   before answering (a small read), so a payment shows up on the next call, not after the 2 minute reuse.
6. If a recompute fails, the old snapshot is served with `stale: true` and its age. It is never served as
   current.

## Alternatives considered

- Raise the 40 s wait. Hides the delay and keeps the dashboard job blocking billing.
- Run dashboard and billing jobs in parallel. Doubles the memory and disk use on a small volume.
- Move the ledgers to SQLite. Larger change and a data migration; offsets give most of the gain.

## Risks

- A snapshot that drifts from the ledgers. Guard: a full recompute once a day compares totals with the
  snapshot and reports any difference.
- Stale numbers that look current. Guard: age is part of every response and a test asserts it.

## Files (expected)

`scripts/billing-summary-worker.js`, `scripts/live-dashboard.js`, a new `scripts/summary-snapshot.js`,
`src/api/server.js` (age fields, webhook invalidation), tests for each.

## Open questions

- Are the ledgers append-only everywhere? Compaction jobs would need to reset the offsets.
- Where on the volume do snapshots live so a deploy keeps them?
