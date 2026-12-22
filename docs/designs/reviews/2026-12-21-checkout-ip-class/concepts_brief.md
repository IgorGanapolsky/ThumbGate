# Concepts brief: tag checkout starts with an IP class

No one was available to answer the Elephant's questions (autonomous run), so the answers below come from the repository and the 2026-12-21 Stripe and Railway evidence. They are assumptions, not confirmations.

## Why
The 30-day Stripe audit found 38 Pro/Team checkout sessions and 0 payment attempts. Railway HTTP logs (7-day retention) showed the 14 POSTs to `/go/pro-direct` in the last week came from an Azure-hosted Windows Chrome (6 in one burst), an Anthropic-range IP, and our own machines. `metadata.uaClass` is `browser` for all of them, so `scripts/checkout-session-count.js` counts them as real people.

## Concept
At click time the checkout gate already has the caller's IP (`clientIpKey`). Classify it against a small, data-driven list of published AI-agent and datacenter ranges and optional owner IPs, and store the result as `metadata.ipClass` (`agent`, `datacenter`, `internal`, `unknown`). The session counter excludes everything except `unknown`... where `unknown` means no known non-human range matched. Tag only; never refuse a click on IP class.

## Assumptions
- Tag, do not block: a residential-IP human who happens to share a range must still be able to pay.
- Only ranges we can name from a public source are shipped: Anthropic 160.79.104.0/21. Azure (20.0.0.0/8) is Microsoft-owned cloud space and was the origin of the Dec 18 burst; ship it as `datacenter`.
- Owner and test IPs come from an environment variable, never from the repository.
- IPv4 only for now; IPv6 callers get `unknown`.
- Existing sessions have no `ipClass`; the counter keeps its current handling for them.

## Out of scope
Blocking, ASN lookups over the network, OpenAI ranges (not verifiable offline), changing prices or trial (pricing thread, PR 6779).
