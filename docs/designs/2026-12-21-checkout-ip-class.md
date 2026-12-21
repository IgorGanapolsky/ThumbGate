# Checkout IP class: stop counting AI agents and our own tests as buyers

Date: 2026-12-21. Author: Claude (autonomous run). Brief: `docs/designs/reviews/2026-12-21-checkout-ip-class/concepts_brief.md`.

## Problem

ThumbGate's real Stripe account showed 38 Pro/Team checkout sessions in 30 days and 0 payment attempts. Railway HTTP logs, kept 7 days, show the 14 clicks on Pay in the last week came from: a Windows Chrome on a Microsoft Azure address (6 clicks in 10 minutes on Dec 18), an address in Anthropic's published range, and our own machines. None looked like a buyer.

Every one of those sessions carries `metadata.uaClass = browser`, because `classifyUserAgentClass` in `scripts/checkout-human-gate.js` looks only at the user agent. `classifySession` in `scripts/checkout-session-count.js` treats `browser` as `human`, so `nonCrawlerStarted` overstates real buyers. Decisions about the checkout (add a trial, redesign pricing) are being made against that number.

The gate already knows the caller's IP (`clientIpKey`) but throws that information away.

## Plan

Vocabulary used here. The *gate* is `scripts/checkout-human-gate.js`: the code that decides whether a click on the Pay button may create a Stripe Checkout Session (a single-use token, a browser-class user agent and rate limits). `clientIpKey(headers, remoteAddress, env)` returns the caller's address as a plain string: behind Railway it is the `x-real-ip` header (the ingress overwrites it, so callers cannot set it); anywhere else it is the socket's remote address; with neither it is the sentinel `no-ip`. It is not hashed. `CLICK_METADATA_KEYS` in `scripts/billing.js` is the list of click facts copied into Stripe session metadata. `nonCrawlerStarted` is the headline "real starts" number printed by `scripts/checkout-session-count.js` and reused by the owner admin page.

Add one tag, `metadata.ipClass`, to every checkout session our server creates, and make the counter use it. Tag only: the gate never refuses a click because of the IP class.

1. New module `scripts/requester-ip-class.js` exports `classifyIp(ip, { env })` returning one of `internal`, `agent`, `datacenter`, `unknown`, `unparsed`.
   - `unparsed`: the value is not a dotted IPv4 (IPv6, `no-ip`, empty, a `host:port` string, malformed). We cannot say anything about it, so it is never counted as a verified start. An IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) is unwrapped and classified as its IPv4.
   - `internal`: the IPv4 matches an exact address or CIDR in the comma-separated env var `THUMBGATE_INTERNAL_IPS` (set in Railway variables by the owner; unset by default). Checked first. It is evaluated at click time and never re-tags old sessions.
   - `agent`: IPv4 inside `160.79.104.0/21`, Anthropic's published outbound range (https://docs.claude.com/en/api/ip-addresses, as of 2026-12-21).
   - `datacenter`: IPv4 inside `20.14.0.0/16`, a Microsoft Azure block (Microsoft publishes Azure ranges as "Azure IP Ranges and Service Tags", https://www.microsoft.com/en-us/download/details.aspx?id=56519). Narrow on purpose: it is the block that produced the Dec 18 burst of 6 clicks in 10 minutes; wider Azure space holds Codespaces, Dev Box and corporate desktops whose users may be buyers. More blocks are added as bursts are observed.
   - `unknown`: a valid IPv4 that matched none of the above. It means "no known non-human range matched", not "a person".
   The classifier never throws.
2. `buildClickMetadata({ headers, claims, ipKey, env })` in the gate gains `ipKey` and `env` and adds `ipClass`, computed inside a `try/catch` that falls back to `unparsed`, so a classifier bug can never break checkout. `admit` passes the `ipKey` it already computes and the `env` in scope in `createHumanGate`. Admission, tokens and limits are unchanged. The doc comment that says the function returns "four keys" is updated to five.
3. `CLICK_METADATA_KEYS` gains `ipClass` (one line); a missing value is written as `unknown` like the other keys. A session that reaches Stripe without passing the gate cannot exist: `createCheckoutSession` refuses when `humanClick.admitted` is not true, so a missing tag only means a session created before this change.
4. `classifySession` in `scripts/checkout-session-count.js` currently returns, in order: `internal` (source `internal_audit`, a QA-style tag in source/utmSource/utmMedium, or an owner email), `human` (`uaClass = browser`), `bot`, `unknownUa`, else `unclassified`. After the existing `internal` checks and before the `uaClass` check it also returns four distinct kinds: `internal` for `ipClass = internal`, `agent` for `ipClass = agent`, `datacenter` for `ipClass = datacenter`, and `ipUnparsed` for `ipClass = unparsed`; for a session with `uaClass = browser` and no `ipClass` at all (created before this change) it returns `noIpClass`. Only `uaClass = browser` with `ipClass = unknown` is `human`. `countSessions` adds `agent`, `datacenter`, `ipUnparsed` and `noIpClass` to `excluded` and to the printed summary, and prints `nonCrawlerStarted` under the name "not known non-human (unverified)". `scripts/owner-admin.js` (line 830) skips the same new kinds when it builds the checkout log, because it calls `classifySession`.

Reporting rule: after this ships, a "checkout start" counts toward buyers only when `ipClass = unknown` and `uaClass = browser`. That number is an upper bound on real buyers, never a count of them: an agent on a residential, mobile, IPv6 or other-cloud address, or one driving the user's own browser, still lands in `unknown`. Sessions before the change are reported as unverified (`noIpClass`), never as human. Every other reader of `metadata.uaClass` is listed under Files; none outside the counter and the owner admin page makes its own human decision.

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
- `scripts/owner-admin.js`

Added:
- `scripts/requester-ip-class.js`
- `tests/requester-ip-class.test.js`
- `.changeset/checkout-ip-class.md`

Tests extended: `tests/checkout-human-gate.test.js` (its `deepEqual` checks on the four click keys at lines 177, 186 and 242 become five), `tests/checkout-session-count.test.js`, `tests/admin-checkout-log.test.js`. Other readers of `uaClass` are `tests/admin-board.test.js` and `tests/owner-checkout-panel.test.js` (fixtures only); `scripts/owner-admin.js:825` only picks sessions that carry the class for its before/after split and is not changed beyond the skip list above.

## Detailed Implementation Plan

1. `scripts/requester-ip-class.js`: `parseIpv4(text)` returns an unsigned 32-bit integer or `null` (exactly four decimal parts, each 0-255, no port, no spaces). `parseCidr('a.b.c.d/n')` returns `{ base, mask }` for n 0-32 or `null`. `inRange(ip, cidr)` is `(ip & mask) >>> 0 === (base & mask) >>> 0`. Ranges are a constant array of `{ cidr, class, source, asOf }`. `classifyIp(ip, { env = process.env } = {})`: coerce to string and trim; strip a leading `::ffff:`; `parseIpv4` null gives `unparsed`; then `THUMBGATE_INTERNAL_IPS` entries (exact IPv4 or CIDR; malformed entries ignored) give `internal`; then the constant ranges in order; else `unknown`. Wrap the body in `try/catch` returning `unparsed`.
2. `scripts/checkout-human-gate.js`: `buildClickMetadata({ headers, claims, ipKey, env })` adds `ipClass` via `safeIpClass(ipKey, env)` (the try/catch wrapper). The gate imports the module object (`const ipClassModule = require('./requester-ip-class')`) and calls `ipClassModule.classifyIp(...)`, so a test can replace it with `mock.method(ipClassModule, 'classifyIp', () => { throw new Error('boom'); })`. With `ipKey` undefined or `no-ip`, `ipClass` is `unparsed`. `admit` passes `ipKey` and `env`. Update the "four keys" comment.
3. `scripts/billing.js`: append `'ipClass'` to `CLICK_METADATA_KEYS`.
4. `scripts/checkout-session-count.js`: new branches in `classifySession` as in Plan step 4; new buckets in `countSessions().excluded` and in the summary string; rename the printed headline to "not known non-human (unverified)". `scripts/owner-admin.js`: extend the skip list at line 830 to `['bot', 'internal', 'agent', 'datacenter', 'ipUnparsed', 'noIpClass']`.
5. Tests: `tests/requester-ip-class.test.js` covers the table below. Committed fixtures use documentation addresses (203.0.113.x) and the range boundaries, not a real visitor's address: `160.79.104.0` and `160.79.111.255` are `agent`, `160.79.103.255` and `160.79.112.0` are `unknown`; `20.14.0.1` and `20.14.255.255` are `datacenter`, `20.15.0.1` is `unknown`; `203.0.113.7` is `unknown`; with `THUMBGATE_INTERNAL_IPS=203.0.113.0/24,20.14.51.42` both `203.0.113.7` and `20.14.51.42` are `internal` (internal beats datacenter); IPv6, empty, `no-ip`, `1.2.3.4:5678`, `999.1.1.1`, a non-string and `undefined` are `unparsed`; `::ffff:160.79.106.1` is `agent`; a malformed env entry does not change results. Gate tests: an admitted click from an `agent` address is still admitted and carries `ipClass: 'agent'`; `buildClickMetadata` returns five keys; a classifier that throws (stubbed) still yields `unparsed` and an admitted click. Counter tests: `agent`, `datacenter`, `internal`, `ipUnparsed` and `noIpClass` sessions are excluded from `nonCrawlerStarted`; `uaClass = browser` with `ipClass = unknown` counts; the summary names the new buckets. Update the existing `deepEqual` key-set assertions listed under Files: the `buildClickMetadata` calls at test lines 177 and 186 pass no `ipKey`, so their expected objects gain `ipClass: 'unparsed'` (and the test that says it fills every missing value with `unknown` is renamed, since `ipClass` fills with `unparsed` when there is no IP); line 242 uses an empty remote address, so it also expects `unparsed`. In `tests/checkout-session-count.test.js` every fixture that is `uaClass: 'browser'` and expected as `human` gets `ipClass: 'unknown'` added, and the `zero` and `countSessions` expected objects gain the four new `excluded` keys (`agent`, `datacenter`, `ipUnparsed`, `noIpClass`). The summary string keeps its current shape and wording, with the headline phrase `from real browsers` replaced by `not known non-human (unverified)` and each new bucket appended to the excluded list as `<n> agent`, `<n> datacenter`, `<n> unparsed IP`, `<n> no IP class`; the test asserts those exact phrases. `parseCidr` handles a `/0` mask explicitly (mask 0, because a 32-bit shift by 32 is a no-op in JavaScript) and rejects any octet with a leading zero (`010.1.1.1` is `unparsed`); the table adds a `/0` and a `/32` entry and an exact-IP env entry. The header comment block of `scripts/checkout-session-count.js` (the bucket list) is updated to match.
6. Changeset `.changeset/checkout-ip-class.md`: front matter `'thumbgate': patch`, one line describing the tag.
7. Verification: run the three test files and `npm test`. After deploy, read the next 5 or more Stripe Checkout Sessions the site creates (`GetCheckoutSessions`, filter `metadata.planId`) and the Railway log of `/go/pro-direct` POSTs for the same window: each session's `ipClass` must agree with its source address (a `unknown` for a plain residential address is expected; all sessions `unparsed` means the IP source is untrusted and is a defect to fix before reporting any number).

## Accepted trade-offs

- `datacenter` is one observed /16, so most Azure-hosted agents are still counted as `unknown`. Accepted: the count is an upper bound on buyers and the cost of a wrong exclusion is only a wrong report.
- Agents on residential, mobile, IPv6 or other-cloud addresses, and agents driving the owner's own browser, are counted as `unknown`. Nothing in this change can see them; the number must keep being described as an upper bound.
- A client that can set `x-real-ip` outside Railway could pick `unknown` for itself; inside Railway the header is overwritten by the ingress. A dynamic owner IP reassigned to someone else would tag that stranger `internal`; the owner reviews `THUMBGATE_INTERNAL_IPS` when their address changes.
- `internal` and `datacenter` are inferences about a network, not about a person. `THUMBGATE_INTERNAL_IPS` lives only in Railway variables, never in the repository or tests, and the raw IP is never stored in Stripe.
- OpenAI and other vendors' agent ranges are deferred because they cannot be verified offline; adding one is a one-line change to the range array with a source and date.
