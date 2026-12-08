# Checkout follow-up report (report-only)

## Problem

ThumbGate records checkout clicks (telemetry) and paid orders (revenue events) in separate local files. Nobody joins them, so a click that never became a paid order goes unseen. The 2026-12 scorecard lesson (Linear AGENT-3764; the daily A+ scorecard grades revenue honesty) is "a checkout click is not a sale": we need a list of clicks that did not convert, so a human or agent can follow up. Today that takes manual grepping of two JSONL files.

## Goals and non-goals

Goals: one command that prints unconverted checkout clicks older than a threshold, with the keys needed to identify the visitor.

Non-goals: the script does not email, message, call Stripe or any network, write files, change billing, or decide who gets contacted. It is not wired into any hook, gate or route and does not change what counts as a checkout click or a paid order. Matching is heuristic (shared identity keys); a click with no matching order may still have paid under an identity we never recorded. The output says "need follow-up", not "lost sale".

## Plan

Add `scripts/checkout-follow-up.js`, exporting `{ buildReport, toMarkdown, readJsonl, main }`.

- `readJsonl(file)`: returns parsed objects, skips blank or malformed lines, and returns `[]` for a missing file.
- `buildReport(pings, orders, { now, hours })`: takes checkout clicks from `pings` using `isCheckoutStartEvent` (exported from `scripts/telemetry-analytics.js`; it accepts the event types in `CHECKOUT_START_EVENT_TYPES`: checkout_start, checkout_bootstrap, diagnostic_checkout_confirmed, pro_checkout_direct_stripe). Event time is the first parseable of `receivedAt`, `timestamp`, `createdAt` (ISO strings or epoch milliseconds); a click with no parseable time is skipped and not counted. Rows the telemetry classifier marked `isExternal: false` or `isBotTraffic: true` are skipped, so internal, test and bot clicks do not reach the list. Counts are per event, not per visitor: one buyer journey can emit several checkout events (see the note in `scripts/telemetry-analytics.js`), so the same person can appear in several rows, which a human should merge by `key`. Orders count when `status` is `paid` or absent (case-insensitive); refunded or failed rows are ignored. It builds a map from each identity key (`installId`, `traceId`, `acquisitionId`, `sessionId`, `visitorId`, `customerId`, each as `key:value`) to the LATEST paid time among those orders; an order with no parseable time counts as paid at any time (safer for a follow-up list). Latest, not earliest, so a repeat buyer's later order still matches a later click. A click counts as paid if any of its keys has a paid time at or after the click time minus 1000 ms (clock skew allowance). `checkoutClicks = paid + tooRecentToJudge + needFollowUp`. Otherwise, if the click is newer than `now - hours`, it counts as `tooRecentToJudge`; else it goes into `items`. Returns `{ generatedAt, thresholdHours, checkoutClicks, paid, tooRecentToJudge, needFollowUp, items }`.
- `toMarkdown(report)`: a summary line plus a table of items.
- `main(argv)`: flags `--dir <feedbackDir>` (default `getFeedbackPaths().FEEDBACK_DIR`), `--hours <n>` (default 24; 0, negative, infinite, missing or non-numeric values fall back to 24, in both `main` and `buildReport`), `--json`. It reads exactly `<dir>/telemetry-pings.jsonl` and `<dir>/revenue-events.jsonl` (not fallback or legacy feedback directories, and not a revenue ledger moved by `THUMBGATE_REVENUE_LEDGER_PATH`, so clicks or orders stored there are missed and their clicks look unpaid; stated limit. A missing revenue file reads as no orders, so run it only where both files live). `customerId` appears on orders but rarely on web clicks, so web clicks mostly match on `acquisitionId`, `visitorId`, `sessionId` or `installId`; match rates are unmeasured. Table cells replace `|` with `/`. `hoursSinceClick` is floored. It prints markdown, or JSON with `--json`, and returns the report object; the process exit code is 0 (the wrapper does not set one). Each `items` entry and table row has `clickedAt` (UTC ISO), `hoursSinceClick`, `eventType`, `source` (source or utmSource), and `key`, the first identity key found on the click (`installId:...`). Raw ids print to stdout; the output is local only. Both files are read fully into memory, fine at current scale.

`package.json` gets two scripts, `report:checkout-follow-up` and `test:checkout-follow-up`, and the test is appended to the `test` chain so `tests/test-suite-parity.test.js` passes. Tests (`tests/checkout-follow-up.test.js`, 8): paid click, unpaid click over 24h, click under 24h, order before the click with non-checkout events ignored, repeat buyer (old plus later order), undated paid order counts and refunded does not, shared-key matching with the 1 second skew boundary, and hours fallback, later-parseable time field and internal-traffic skip.

## Alternatives

1. Query Stripe directly. Rejected: needs credentials and network, and is a billing path; local files are enough for a first report.
2. Put the join into `scripts/telemetry-analytics.js`. Rejected: that module feeds the dashboard and server; a separate report-only script keeps the blast radius at zero.
3. Match on one key only (installId). Rejected: many clicks carry only a session or visitor id.
4. Send follow-up messages automatically. Rejected: outbound contact needs the do-not-contact check and a human decision; this change only produces the list.

## Detailed Implementation Plan

1. Add `scripts/checkout-follow-up.js` as above, with a `require.main === module` wrapper that calls `main()`.
2. Add `tests/checkout-follow-up.test.js` with the cases listed in the Plan, using temp directories under `os.tmpdir()`.
3. Edit `package.json`: add the two scripts and append `&& npm run test:checkout-follow-up` to `test`.
4. Run `node --test tests/checkout-follow-up.test.js`, `node --test tests/test-suite-parity.test.js`, and `node scripts/checkout-follow-up.js --dir <empty tmp> --json`, which must print `checkoutClicks`, `paid`, `tooRecentToJudge` and `needFollowUp` all 0, `items` empty, and exit 0.

## Files

- `scripts/checkout-follow-up.js` (new; `config/design-review-policy.json` classifies it as a billing path by its name, which is why this design exists)
- `tests/checkout-follow-up.test.js` (new)
- `package.json` (two scripts and the test chain)

## Accepted trade-offs

Matching is by shared keys, so an order recorded under a different identity makes a paying customer appear in the list. The report is advisory and says so. The file lives under a name containing "checkout", so the design-review policy classifies it as billing even though it only reads local files.

<!-- design-review
verdict: GO
doc_sha256: ab4b0a208a5078142c1bf056e6d65ded68ef5ae8ec7a4a4a26655d581291c600
author_run: session_01XTbxEYbvKMx7H5AggoXdN6
stamped_at: 2026-12-08T19:10:41Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-08-checkout-follow-up/comprehension.md
report_sha256 comprehension: 23d92334de229b3d6e56e00d694657e39c99b06bab02fa244c47d25f8132e956
review adversarial: docs/designs/reviews/2026-12-08-checkout-follow-up/adversarial.md
report_sha256 adversarial: ef66ef27500323297775de7e3de7942dccd9ee29e5c93a4476c54221396bf529
review readiness: docs/designs/reviews/2026-12-08-checkout-follow-up/readiness.md
report_sha256 readiness: 3cc88152834ac3c7ce049c275461596648212349585a158f7cd83be322539da8
-->
