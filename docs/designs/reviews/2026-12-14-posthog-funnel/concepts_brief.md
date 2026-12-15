# Measuring the public funnel

Visitors choose whether to share browser analytics. Operators need one page view per consenting visit, install and checkout signals, and a separate count of confirmed Stripe sessions. Use the existing project, banner, first-party proxy and revenue claim. Avoid new cookies for tracking, URL or form data, financial ledger changes, duplicate delivery and any new checkout dependency. An outage may lose analytics. It must never lose a payment or delay fulfillment.

## 2026-12-15 contract correction

One explicit enable flag controls browser configuration, the proxy and payment capture. Missing or invalid project token fails closed. Public and paid wire events carry is_test:false to match the existing customer charts; diagnostics remain true. Public browser consent stays separate from first-party telemetry. PR #6327 must reject web events, including old queued rows, before joint enablement. These changes correct compatibility and privacy without claiming new buyers or revenue.
