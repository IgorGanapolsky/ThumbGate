# Checkout IP class: stop counting AI agents and our own tests as buyers

Date: 2026-12-21. Author: Claude (autonomous run). Brief: `docs/designs/reviews/2026-12-21-checkout-ip-class/concepts_brief.md`.

## Problem

ThumbGate's real Stripe account showed 38 Pro/Team checkout sessions in 30 days and 0 payment attempts. Railway HTTP logs, kept 7 days, show the 14 clicks on Pay in the last week came from: a Windows Chrome on a Microsoft Azure address (6 clicks in 10 minutes on Dec 18), an address in Anthropic's published range, and our own machines. None looked like a buyer.

Every one of those sessions carries `metadata.uaClass = browser`, because `classifyUserAgentClass` in `scripts/checkout-human-gate.js` looks only at the user agent. `classifySession` in `scripts/checkout-session-count.js` treats `browser` as `human`, so `nonCrawlerStarted` overstates real buyers. Decisions about the checkout (add a trial, redesign pricing) are being made against that number.

The gate already knows the caller's IP (`clientIpKey`) but throws that information away.

## Plan

Add one tag, `metadata.ipClass`, to every checkout session our server creates, and make the counter use it. Tag only: the gate never refuses a click because of the IP class.

1. New module `scripts/requester-ip-class.js` exports `classifyIp(ip, { env })` returning one of `agent`, `datacenter`, `internal`, `unknown`.
   - `agent`: IPv4 inside `160.79.104.0/21` (Anthropic's published outbound range for Claude browsing).
   - `datacenter`: IPv4 inside `20.0.0.0/8` (Microsoft Azure space; source of the Dec 18 burst).
   - `internal`: IPv4 listed (exact address or CIDR) in the comma-separated env var `THUMBGATE_INTERNAL_IPS`. Checked first, so an owner on a datacenter address is `internal`.
   - `unknown`: anything else, including IPv6, malformed input or an empty value. `unknown` means no known non-human range matched; it does not prove a person.
2. `buildClickMetadata` in `scripts/checkout-human-gate.js` takes the IP key it already computes and adds `ipClass`. `admit` passes `clientIpKey(...)` through; behaviour of admission, tokens and limits is unchanged.
3. `CLICK_METADATA_KEYS` in `scripts/billing.js` gains `ipClass` so the value reaches Stripe metadata. A missing value becomes the word `unknown`, like the other keys.
4. `classifySession` in `scripts/checkout-session-count.js` returns `agent` for `ipClass = agent`, `datacenter` for `datacenter`, and `internal` for `internal`, before the `uaClass` check. `countSessions` adds `agent` and `datacenter` to `excluded` and the printed summary names them. Sessions without `ipClass` (created before this change) keep their current classification.

Reporting rule: after this ships, "real checkout starts" means sessions with `ipClass = unknown` and `uaClass = browser`. Earlier sessions are reported with their count marked unverifiable.

## Alternatives

- Block agent and datacenter IPs at the gate: rejected. A person on a corporate VPN or cloud desktop would lose the ability to pay, and the evidence is a tag problem (bad counts), not a security problem.
- Look up the ASN over the network per click: rejected. It adds latency and a dependency to the click path; a static list is enough for the ranges seen.
- Classify later from Railway logs: rejected. Logs are kept 7 days and are not joined to Stripe sessions.
- Put the IP itself in Stripe metadata: rejected. It stores personal data in a third party for no extra counting benefit.
- Add OpenAI and other agent ranges now: deferred. They cannot be verified offline; the list is data in one file so they can be added with a source.

## Files

Edited:
- `scripts/checkout-human-gate.js`
- `scripts/checkout-session-count.js`
- `scripts/billing.js`

Added:
- `scripts/requester-ip-class.js`
- `tests/requester-ip-class.test.js`
- `.changeset/checkout-ip-class.md`

Tests extended: `tests/checkout-human-gate.test.js`, `tests/checkout-session-count.test.js`.

## Detailed Implementation Plan

1. `scripts/requester-ip-class.js`: parse a dotted IPv4 into an unsigned 32-bit integer (reject anything that is not four 0-255 decimal parts); parse `a.b.c.d/n` (n 0-32) into base and mask; `matches(ip, cidr)` compares `(ip & mask) === (base & mask)`. Ranges are a constant array of `{ cidr, class, source }`. `classifyIp(ip, { env = process.env } = {})` strips a leading `::ffff:` IPv4-mapped prefix, checks `THUMBGATE_INTERNAL_IPS` entries first, then the constant ranges in order, else returns `unknown`. It never throws; malformed env entries are ignored.
2. `scripts/checkout-human-gate.js`: `buildClickMetadata({ headers, claims, ipKey, env })` adds `ipClass: classifyIp(ipKey, { env })`. In `admit`, call it with the `ipKey` already computed. `clientIpKey` returns `no-ip` when there is no address; that classifies as `unknown`.
3. `scripts/billing.js`: append `'ipClass'` to `CLICK_METADATA_KEYS` (one line).
4. `scripts/checkout-session-count.js`: in `classifySession`, after the `internal_audit` and QA-tag checks, return `agent`, `datacenter` or `internal` from `metadata.ipClass`; add the two new buckets to `excluded` in `countSessions` and to the summary string.
5. Tests: `classifyIp` table (Anthropic edge addresses 160.79.104.0 and 160.79.111.255 are `agent`, 160.79.112.0 is `unknown`; 20.14.51.42 is `datacenter`; owner env override beats datacenter; IPv6, empty, `no-ip`, malformed CIDR in env are `unknown`; IPv4-mapped IPv6 is classified by its IPv4). Gate test: an admitted click from 160.79.106.146 returns `ipClass: agent` and is still admitted. Counter test: sessions with `ipClass` agent, datacenter, internal are excluded and not counted as `nonCrawlerStarted`; a session with no `ipClass` is unchanged.
6. Changeset `.changeset/checkout-ip-class.md` (patch) describing the tag.
7. Verify: run the three test files, `npm test`, then after deploy confirm that the next Stripe Checkout Session created by the site carries `metadata.ipClass`.

## Accepted trade-offs

- `20.0.0.0/8` is broad: it also holds some Microsoft-hosted corporate desktops. Those buyers would be counted as `datacenter` in reports but can still pay, because nothing is blocked.
- IPv6 callers are always `unknown`, so an agent on IPv6 is still counted. Acceptable for now: all observed bursts were IPv4.
