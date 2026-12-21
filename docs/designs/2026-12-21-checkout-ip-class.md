# Checkout IP class: stop counting AI agents and our own tests as buyers

Date: 2026-12-21. Author: Claude (autonomous run). Brief: `docs/designs/reviews/2026-12-21-checkout-ip-class/concepts_brief.md`.

## Problem

ThumbGate's real Stripe account showed 38 Pro/Team checkout sessions in 30 days and 0 payment attempts. Railway HTTP logs, kept 7 days, show the 14 clicks on Pay in the last week came from: a Windows Chrome on a Microsoft Azure address (6 clicks in 10 minutes on Dec 18), an address in Anthropic's published range, and our own machines. None looked like a buyer.

Every one of those sessions carries `metadata.uaClass = browser`, because `classifyUserAgentClass` in `scripts/checkout-human-gate.js` looks only at the user agent. `classifySession` in `scripts/checkout-session-count.js` treats `browser` as `human`, so `nonCrawlerStarted` overstates real buyers. Decisions about the checkout (add a trial, redesign pricing) are being made against that number.

The gate already knows the caller's IP (`clientIpKey`) but throws that information away.

## Plan

Vocabulary used here. The *gate* is `scripts/checkout-human-gate.js`: the code that decides whether a click on the Pay button may create a Stripe Checkout Session (a single-use token, a browser-class user agent and rate limits). `clientIpKey(headers, remoteAddress, env)` returns the caller's address as a plain string: behind Railway it is the `x-real-ip` header (the ingress overwrites it, so callers cannot set it); anywhere else it is the socket's remote address; with neither it is the sentinel `no-ip`. It is not hashed. `CLICK_METADATA_KEYS` in `scripts/billing.js` is the list of click facts copied into Stripe session metadata. `nonCrawlerStarted` is the headline "real starts" number printed by `scripts/checkout-session-count.js` and reused by the owner admin page.

Add one tag, `metadata.ipClass`, to every checkout session our server creates, and make the counter use it. Tag only: the gate never refuses a click because of the IP class.

1. `scripts/checkout-human-gate.js` gains and exports `classifyIp(ip, { env })`, returning one of `internal`, `agent`, `datacenter`, `unknown`, `unparsed`. It lives in the gate file, not a new module, so the npm package file list and its size ceilings do not change.
   - `unparsed`: the value is not a dotted IPv4 (IPv6, `no-ip`, empty, a `host:port` string, malformed, an octet with a leading zero). We cannot say anything about it, so it is never counted as a start that might be a person. An IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) is unwrapped and classified as its IPv4.
   - `internal`: the IPv4 matches an exact address or CIDR in the comma-separated env var `THUMBGATE_INTERNAL_IPS` (set in Railway variables by the owner; unset by default). Checked first. It is evaluated at click time and never re-tags old sessions.
   - `agent`: IPv4 inside `160.79.104.0/21`, Anthropic's published outbound range (https://docs.claude.com/en/api/ip-addresses, as of 2026-12-21).
   - `datacenter`: IPv4 inside `20.14.0.0/16`, a Microsoft Azure block (Microsoft publishes Azure ranges as "Azure IP Ranges and Service Tags", https://www.microsoft.com/en-us/download/details.aspx?id=56519). Narrow on purpose: it is the block that produced the Dec 18 burst of 6 clicks in 10 minutes; wider Azure space holds Codespaces, Dev Box and corporate desktops whose users may be buyers. More blocks are added as bursts are observed.
   - `unknown`: a valid IPv4 that matched none of the above. It means "no known non-human range matched", not "a person".
   The classifier never throws.
2. `buildClickMetadata({ headers, claims, ipKey, env })` gains `ipKey` and `env` and adds `ipClass` via `safeIpClass(ipKey, env)`, a `try/catch` wrapper that falls back to `unparsed`, so a classifier bug can never break checkout. The wrapper calls `classifyIp` through the module's own exports object (`module.exports.classifyIp(...)`), so a test can replace it with `mock.method(require('../scripts/checkout-human-gate'), 'classifyIp', () => { throw new Error('boom'); })`. With `ipKey` undefined or `no-ip`, `ipClass` is `unparsed`. `admit` passes the `ipKey` it already computes and the `env` in scope in `createHumanGate`. Admission, tokens and limits are unchanged. The doc comment that says the function returns "four keys" is updated to five.
3. `CLICK_METADATA_KEYS` in `scripts/billing.js` gains `ipClass` (one line). `resolveClickMetadata` writes `unparsed` (not `unknown`) for a missing `ipClass`, a per-key exception, so a caller that did not supply the tag can never count as a possible person. A session reaches Stripe only through an admitted click (`createCheckoutSession` refuses when `humanClick.admitted` is not true), so a missing tag on a stored session only means it was created before this change.
4. `classifySession` in `scripts/checkout-session-count.js` currently returns, in order: `internal` (source `internal_audit`, a QA-style tag in source/utmSource/utmMedium, or an owner email), `human` (`uaClass = browser`), `bot`, `unknownUa`, else `unclassified`. To keep every consumer's buckets summing to `started`, the change adds no new kind and no new `excluded` key; it maps onto the existing ones. After the existing `internal` checks and before the `uaClass` check: `ipClass = internal` returns `internal`; `ipClass = agent` or `datacenter` returns `bot` (the existing bucket for non-human traffic); `ipClass = unparsed`, or `uaClass = browser` with no `ipClass` at all (a session created before this change), returns `unclassified` (the existing bucket for "cannot be told apart"). Only `uaClass = browser` with `ipClass = unknown` stays `human`. `countSessions`, the `--json` output and `sessionBuckets` in `scripts/owner-admin.js` are therefore unchanged in shape, `human + bot + notClassified + internal` still equals `started`, and `scripts/owner-admin.js` needs no edit: it already skips `bot` and `internal` and shows `unclassified` as `not_classified`. The revenue filter at `owner-admin.js:734` (which drops `internal`) now also drops a paid session whose click came from an owner address in `THUMBGATE_INTERNAL_IPS`; that is intended, they are the owner's own purchases. The printed headline in `checkout-session-count.js` is renamed from "from real browsers" to "not known non-human (unverified)"; the excluded line is unchanged.

Reporting rule: after this ships, a "checkout start" counts toward buyers only when `ipClass = unknown` and `uaClass = browser`. That number is an upper bound on real buyers, never a count of them: an agent on a residential, mobile, IPv6 or other-cloud address, or one driving the user's own browser, still lands in `unknown`. Sessions before the change are reported as unclassified, never as human. The loss of detail (an agent session is now counted in `bot`) is accepted; the per-session `ipClass` stays in Stripe metadata for anyone who needs the split.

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
- `.changeset/checkout-ip-class.md`

Tests extended (no new test file, so the suite manifest is unchanged): `tests/checkout-human-gate.test.js` (its `deepEqual` checks on the four click keys at lines 177, 186 and 242 become five; the `humanClick` fixtures at lines 772 and 791 that pass metadata with no `ipClass` now expect `ipClass: 'unparsed'`), `tests/checkout-session-count.test.js`, `tests/admin-board.test.js` and `tests/owner-checkout-panel.test.js` (their fixtures that are `uaClass: 'browser'` and expected as humans gain `ipClass: 'unknown'`; their bucket-sum assertions are unchanged), and `tests/admin-checkout-log.test.js` (same fixture edit). `tests/checkout-utm-attribution.test.js`, `tests/stripe-checkout-abandonment-fix.test.js` and `tests/owner-money-stripe.test.js` only mention `uaClass` in fixtures that do not assert on human or not-human classification and are not changed. `scripts/owner-admin.js` is read, not edited. `package.json` is not edited because no file is added to the package.

## Detailed Implementation Plan

1. `scripts/checkout-human-gate.js`: add `parseIpv4(text)` (unsigned 32-bit integer or `null`: exactly four decimal parts, each 0-255, no leading zero except `0` itself, no port, no spaces), `parseCidr('a.b.c.d/n')` (`{ base, mask }` for n 0-32 or `null`; n = 0 gives mask 0 explicitly because a 32-bit shift by 32 is a no-op in JavaScript), `inRange`, a constant `IP_RANGES` array of `{ cidr, class, source, asOf }`, `classifyIp`, and `safeIpClass`. `classifyIp(ip, { env = process.env } = {})`: coerce to string and trim; strip a leading `::ffff:`; `parseIpv4` null gives `unparsed`; then `THUMBGATE_INTERNAL_IPS` entries (exact IPv4 or CIDR; malformed entries ignored) give `internal`; then `IP_RANGES` in order; else `unknown`; wrapped in `try/catch` returning `unparsed`. Export `classifyIp`. `buildClickMetadata` and `admit` change as in Plan step 2.
2. `scripts/billing.js`: append `'ipClass'` to `CLICK_METADATA_KEYS`; in `resolveClickMetadata` use `'unparsed'` as the fill value for `ipClass` only.
3. `scripts/checkout-session-count.js`: new branches in `classifySession` as in Plan step 4; rename the printed headline; update the header comment block (the bucket list) to describe the mapping.
4. Tests, added to the existing files above. `classifyIp` table: `160.79.104.0` and `160.79.111.255` are `agent`; `160.79.103.255` and `160.79.112.0` are `unknown`; `20.14.0.1` and `20.14.255.255` are `datacenter`; `20.15.0.1` is `unknown`; `203.0.113.7` (documentation range, used instead of any real visitor's address) is `unknown`; with `THUMBGATE_INTERNAL_IPS=203.0.113.0/24,20.14.51.42,198.51.100.9/32` both `203.0.113.7` and `20.14.51.42` and `198.51.100.9` are `internal` (internal beats datacenter); a `/0` entry classifies every IPv4 as `internal`; IPv6, empty, `no-ip`, `1.2.3.4:5678`, `999.1.1.1`, `010.1.1.1`, a non-string and `undefined` are `unparsed`; `::ffff:160.79.106.1` is `agent`; a malformed env entry does not change other results. Gate tests: an admitted click from an `agent` address is still admitted and carries `ipClass: 'agent'`; `buildClickMetadata` returns five keys, and without an `ipKey` its `ipClass` is `unparsed` (the test that says missing values fill with `unknown` is renamed accordingly); a throwing `classifyIp` (via `mock.method`) still yields `unparsed` and an admitted click. Counter tests: `ipClass` `agent` and `datacenter` count under `excluded.bot`, `internal` under `excluded.internal`, `unparsed` and a missing `ipClass` under `excluded.unclassified`, and `uaClass = browser` with `ipClass = unknown` is the only `nonCrawlerStarted`; the printed text contains `not known non-human (unverified)`. Admin tests keep asserting that every started session lands in exactly one bucket.
5. Changeset `.changeset/checkout-ip-class.md`: front matter `'thumbgate': patch`, one line describing the tag.
6. Verification: run the touched test files and `npm test`. After deploy, read the next 5 or more Stripe Checkout Sessions the site creates (`GetCheckoutSessions`, filter `metadata.planId`) and the Railway log of `/go/pro-direct` POSTs for the same window: each session's `ipClass` must agree with its source address (`unknown` for a plain residential address is expected; every session `unparsed` means the IP source is untrusted and is a defect to fix before reporting any number).

## Accepted trade-offs

- Agent and datacenter sessions are counted with `bot`, and pre-change sessions with `unclassified`, so reports lose the split (it stays in Stripe metadata). Accepted to keep every consumer's buckets unchanged.
- `datacenter` is one observed /16, so most Azure-hosted agents are still counted as `unknown`. Accepted: the count is an upper bound on buyers and the cost of a wrong exclusion is only a wrong report.
- Agents on residential, mobile, IPv6 or other-cloud addresses, and agents driving the owner's own browser, are counted as `unknown`. Nothing in this change can see them; the number must keep being described as an upper bound.
- A client that can set `x-real-ip` outside Railway could pick `unknown` for itself; inside Railway the header is overwritten by the ingress. A dynamic owner IP reassigned to someone else would tag that stranger `internal`; the owner reviews `THUMBGATE_INTERNAL_IPS` when their address changes.
- `internal` and `datacenter` are inferences about a network, not about a person. `THUMBGATE_INTERNAL_IPS` lives only in Railway variables, never in the repository or tests, and the raw IP is never stored in Stripe.
- OpenAI and other vendors' agent ranges are deferred because they cannot be verified offline; adding one is a one-line change to the range array with a source and date.

<!-- design-review
verdict: GO
doc_sha256: 0638a3040baf832938de6a726254cfdfad81173b83260925928335aee2e6342e
author_run: session_01XTbxEaqVhpboifpDNyJQyj
stamped_at: 2026-12-21T19:02:51Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-21-checkout-ip-class/comprehension.md
report_sha256 comprehension: 69374cab12b97e5c9c902d77488c1e8893a1dfb727b60ebab9f0f860d72d4188
review adversarial: docs/designs/reviews/2026-12-21-checkout-ip-class/adversarial.md
report_sha256 adversarial: 7df423466dd884c7bf6ee6a9b9dfce7a4914563d1f2889a71aacf4763ff4a497
review readiness: docs/designs/reviews/2026-12-21-checkout-ip-class/readiness.md
report_sha256 readiness: bd06ccf919cb9e24bacdf9733876f9284e4513d6ff212c308540e2a490566605
-->
