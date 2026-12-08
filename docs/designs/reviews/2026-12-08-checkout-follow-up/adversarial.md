---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-08-checkout-follow-up.md
doc_sha256: 72c78f32a601f05dcb4e73bef61d06deebd02a135f1c67ecbfbfc403cfe9dc54
reviewer_run: a85f71d41d94f978e
verdict: GO
blockers: 0
---
Round 2 (fresh reviewer). Round 1 (run ad54de18aed2a273c) returned NO-GO on a Major: the earliest-paid-time rule gave false follow-ups for repeat buyers. That was fixed (latest paid time per key, undated orders count as paid) with tests, then this round ran.

No Blocker. Verified agreeing: isCheckoutStartEvent export and four event types, seven tests, package scripts, latest-paid rule, skew boundary, order field names in billing.js.

Major findings and resolution:
1. `--hours` negative contradicted the doc. Fixed: `buildReport` and `main` fall back to 24 for non-finite or non-positive values; test added.
2. Time parsing took the first truthy field, not the first parseable. Fixed: iterates all three fields, accepts epoch numbers; test added. Skipped undated clicks stay uncounted and the doc says so.
3. No filtering of internal or bot traffic. Fixed: skips `isExternal === false` and `isBotTraffic === true`; test covers isExternal.
4. Per-event, not per-visitor counts. Documented in the doc (merge by key); not deduplicated. Accepted: report-only, human merges.
5. Input scope: ledger path override, missing revenue file, customerId rarely on clicks. Documented as stated limits; match rate is unmeasured.
Nit: floor on hoursSinceClick (documented), pipe escaping (done), memory use (documented as fine at current scale), duplicated billing paragraph.
