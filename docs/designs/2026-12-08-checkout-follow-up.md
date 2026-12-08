# Checkout follow-up report (report-only)

## Problem

ThumbGate records checkout clicks (telemetry) and paid orders (revenue events) in separate local files. Nobody joins them, so a click that never became a paid order goes unseen. The 2026-12 scorecard lesson is "a checkout click is not a sale": we need a list of clicks that did not convert, so a human or agent can follow up. Today that takes manual grepping of two JSONL files.

## Goals and non-goals

Goals: one command that prints unconverted checkout clicks older than a threshold, with the keys needed to identify the visitor.

Non-goals: the script does not email, message, call Stripe or any network, write files, change billing, or decide who gets contacted. It is not wired into any hook, gate or route and does not change what counts as a checkout click or a paid order. Matching is heuristic (shared identity keys); a click with no matching order may still have paid under an identity we never recorded. The output says "need follow-up", not "lost sale".

## Plan

Add `scripts/checkout-follow-up.js`, exporting `{ buildReport, toMarkdown, readJsonl, main }`.

- `readJsonl(file)`: returns parsed objects, skips blank or malformed lines, and returns `[]` for a missing file.
- `buildReport(pings, orders, { now, hours })`: takes checkout clicks from `pings` using `isCheckoutStartEvent` (exported from `scripts/telemetry-analytics.js`). It builds a map from each identity key (`installId`, `traceId`, `acquisitionId`, `sessionId`, `visitorId`, `customerId`, each as `key:value`) to the earliest paid time among orders with `status` paid. A click counts as paid if any of its keys has a paid time at or after the click time minus 1000 ms (clock skew allowance). Otherwise, if the click is newer than `now - hours`, it counts as `tooRecentToJudge`; else it goes into `items`. Returns `{ generatedAt, thresholdHours, checkoutClicks, paid, tooRecentToJudge, needFollowUp, items }`.
- `toMarkdown(report)`: a summary line plus a table of items.
- `main(argv)`: flags `--dir <feedbackDir>` (default `getFeedbackPaths().feedbackDir`), `--hours <n>` (default 24), `--json`. Prints markdown, or JSON with `--json`, and returns exit 0. A bad `--hours` value falls back to 24.

`package.json` gets two scripts, `report:checkout-follow-up` and `test:checkout-follow-up`, and the test is appended to the `test` chain so `tests/test-suite-parity.test.js` passes. Tests (`tests/checkout-follow-up.test.js`): click with a later paid order, click with none older than 24h, click under 24h, order before the click, and non-checkout events ignored.

## Alternatives

1. Query Stripe directly. Rejected: needs credentials and network, and is a billing path; local files are enough for a first report.
2. Put the join into `scripts/telemetry-analytics.js`. Rejected: that module feeds the dashboard and server; a separate report-only script keeps the blast radius at zero.
3. Match on one key only (installId). Rejected: many clicks carry only a session or visitor id.
4. Send follow-up messages automatically. Rejected: outbound contact needs the do-not-contact check and a human decision; this change only produces the list.

## Detailed Implementation Plan

1. Add `scripts/checkout-follow-up.js` as above, with a `require.main === module` wrapper that calls `main(process.argv.slice(2))` and sets `process.exitCode`.
2. Add `tests/checkout-follow-up.test.js` with the cases listed in the Plan, using temp directories under `os.tmpdir()`.
3. Edit `package.json`: add the two scripts and append `&& npm run test:checkout-follow-up` to `test`.
4. Run `node --test tests/checkout-follow-up.test.js`, `node --test tests/test-suite-parity.test.js`, and `node scripts/checkout-follow-up.js --dir <empty tmp> --json`, which must print zeros and exit 0.

## Files

- `scripts/checkout-follow-up.js` (new, the protected billing-path file)
- `tests/checkout-follow-up.test.js` (new)
- `package.json` (two scripts and the test chain)

## Accepted trade-offs

Matching is by shared keys, so an order recorded under a different identity makes a paying customer appear in the list. The report is advisory and says so. The file lives under a name containing "checkout", so the design-review policy classifies it as billing even though it only reads local files.
