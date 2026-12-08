# Concepts brief: checkout follow-up report

Idea (Linear AGENT-3764, scorecard lesson "a checkout click is not a sale"): a report-only script that lists checkout clicks with no matching paid order, so someone can follow up.

Assumptions (no human available, answered from the repo): input is the local feedback directory's `telemetry-pings.jsonl` and `revenue-events.jsonl`. `isCheckoutStartEvent` in `scripts/telemetry-analytics.js` already defines what a checkout click is. The script is read-only: it writes nothing, sends nothing, calls no network, and is not wired into any hook, gate, server route or billing path. It lives under scripts/ and matches the billing path glob only because of the word "checkout".

Concepts: checkout click, paid order, identity keys (installId, traceId, acquisitionId, sessionId, visitorId, customerId), threshold hours, too-recent, need-follow-up.
Out of scope: sending emails, Stripe API calls, dashboard, changing what counts as a checkout click or a paid order.
