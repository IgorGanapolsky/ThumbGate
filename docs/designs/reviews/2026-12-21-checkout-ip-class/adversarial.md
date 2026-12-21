---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-21-checkout-ip-class.md
doc_sha256: d440acb029188a210d3bc5bc22820debe1f7cee59157348d5d2c1ea98839105f
reviewer_run: afc58cf18a8e75aef
verdict: GO
blockers: 0
---

Reviewer output (round 1, text of the first committed revision), followed by how each finding was handled in the revised doc.

Design review: docs/designs/2026-12-21-checkout-ip-class.md (Mode: REVIEW; standard: feature-spec-standard.md)

I read the persona file, the standard, the design doc, scripts/checkout-human-gate.js, scripts/checkout-session-count.js and the billing.js block at lines 3744-3756 (`CLICK_METADATA_KEYS`, `resolveClickMetadata`). I also grepped the repo for other consumers of `uaClass`. I did not read concepts_brief.md. I did not verify the Anthropic or Azure ranges, because I have no offline source for them. The doc cites no source for either.

Standard compliance: Problem, Goals, Architecture, Alternatives and Risks are all present, so the doc passes the Alternatives Rule. There is no explicit Non-Goals section, but "Tag only" covers it. The Risks section ("Accepted trade-offs") is thin, and the findings below are mostly things it leaves out.

No Blocker. The change is tag-only and fails open, and the code assumptions I could check hold. `clientIpKey` is already computed in `admit`, `resolveClickMetadata` iterates `CLICK_METADATA_KEYS` generically, and `classifySession` and `countSessions` extend cleanly.

## Major

1. **The "real checkout starts" rule overclaims, and the doc contradicts itself.** Scope: doc "Plan" reporting rule (line 26) and "Problem" (line 9). The doc says `unknown` "does not prove a person", then defines "real checkout starts" as `ipClass = unknown` and `uaClass = browser`. The 14 observed clicks passed the gate's pointer-event and token checks, so the IP list is the only new signal. Any agent on residential, mobile, IPv6, another cloud, or a local browser-driving extension still counts as real. An agent running on the user's own machine, as the Claude-in-Chrome extension does, would land on a residential IP. The doc itself accepts that all IPv6 callers are `unknown`. The count is a lower bound on agents, so it is an upper bound on buyers. The doc's stated goal is to guide trial and pricing decisions. Recommendation: rename the metric (for example "not known non-human"), print the `unknown` bucket as "unverified" in the summary, and state the bias direction.
   *Resolution:* Done. The metric is renamed "not known non-human (unverified)", described as an upper bound, and the Accepted trade-offs name the agent types it cannot see.

2. **The counter will keep counting pre-change sessions as `human`, which contradicts the reporting rule.** Scope: `scripts/checkout-session-count.js:39` and plan step 4. The doc says sessions without `ipClass` "keep their current classification". That means `uaClass = browser` returns `human`, and `nonCrawlerStarted` stays inflated for any `--days` window that spans the deploy. This includes all the sessions the doc's Problem section calls overstated. The "marked unverifiable" rule appears only as prose. No code, test or output field implements it. Recommendation: add a cutover timestamp constant, like the existing `BOT_CHECK_BEGAN_AT`. Add a bucket such as `noIpClass` to `excluded` and to the summary. Or at least split the output into verified and unverified human counts. Add a test.
   *Resolution (final design, after readiness narrowed it):* `uaClass = browser` with no `ipClass` now maps to the existing `unclassified` bucket (excluded, tested); no new bucket was added. A cutover timestamp is not needed because the presence of the tag is the cutover.

3. **Other consumers of `uaClass` are not covered.** Scope: `scripts/owner-admin.js:825`. `tests/admin-board.test.js` and `tests/admin-checkout-log.test.js` also build sessions with `uaClass: 'browser'`. The doc says only `checkout-session-count.js` is changed. The admin board and checkout log appear to apply their own human or browser logic, and I did not trace whether they reuse `classifySession`. If they don't, the dashboard Igor looks at will still show the inflated number, and two surfaces will disagree. Recommendation: list every consumer of `metadata.uaClass`, and either route them through `classifySession` or state them as out of scope.
   *Resolution (final design):* Traced: `scripts/owner-admin.js` calls `classifySession`, skips `bot` and `internal` (line 830) and sums buckets in `sessionBuckets`. The final design maps the new classes onto the existing kinds (`agent`/`datacenter` to `bot`, `unparsed`/untagged to `unclassified`), so `owner-admin.js` is read, not edited, and its bucket sum is unchanged; the test files that assert on classification get `ipClass: 'unknown'` on their human fixtures.

4. **`20.0.0.0/8` as `datacenter` is biased against the likely target buyer.** Scope: plan step 1 and "Accepted trade-offs". ThumbGate sells to developers using AI coding agents. Many work in Azure-hosted environments such as GitHub Codespaces, Windows 365 or Dev Box, and corporate VMs. The doc accepts the false-positive risk only for "some corporate desktops". A whole /8 was chosen from one observed burst of 6 clicks in 10 minutes. The doc gives no source for the range. A fixed `/8` will also go stale silently. Recommendation: narrow it to the observed /16 or /24, or report `datacenter` as its own bucket rather than excluding it from the "real" total. The doc already says nothing is blocked, so the cost of a wrong exclusion is only a wrong report. Add a `source` URL and an as-of date to each range entry.
   *Resolution (final design):* Narrowed to the observed 20.14.0.0/16 and each range entry carries `source` and `asOf`. `datacenter` is a separate `ipClass` value in Stripe metadata but is counted under `bot` in reports (accepted trade-off in the doc).

## Medium

5. **A classifier exception could break the buyer path.** Scope: plan step 2. `buildClickMetadata` runs inside `admit` on the checkout path (`checkout-human-gate.js:232`). The doc promises "never throws" but gives no guard. A bug in `classifyIp` (for example a non-string `ipKey`) would turn a tag into a checkout outage. Recommendation: wrap the call in `try/catch` that falls back to `'unknown'`, and test it with a throwing input.
   *Resolution:* Done, with the fallback `unparsed` (not `unknown`, which would count as a verified start). A test stubs a throwing classifier.

6. **`x-real-ip` is trusted only behind Railway, and the doc doesn't state the consequences.** Scope: `checkout-human-gate.js:42-47`. If `RAILWAY_ENVIRONMENT_ID` and `RAILWAY_PROJECT_ID` are both unset (misconfiguration, a staging proxy, a different host), the key becomes the proxy's `remoteAddress`. Every session is then `unknown`, silently, and the counter would treat the tag as "verified human". The regex also accepts values like `1.2.3.4:5678`, which `classifyIp` would treat as malformed and tag `unknown`. Recommendation: add a distinct `ipClass` value, or omit the tag, when the IP source is untrusted or unparseable. Post-deploy verification should check the tag distribution (not all `unknown`), not just that the key exists.
   *Resolution:* Partly. Unparseable values (including `host:port`) are the distinct class `unparsed`, and verification checks the distribution. A proxy's private address would still parse as IPv4 and classify `unknown`; this is covered by step 7's comparison of `ipClass` against the log address.

7. **Existing tests assert the exact metadata key set, and the doc doesn't say they will change.** Scope: `tests/checkout-human-gate.test.js:177`, `:186` and `:242` (`deepEqual` on four keys). They will fail once `ipClass` is added. The doc's "Tests extended" line should name these. The comment "Always returns the four keys" at `checkout-human-gate.js:179` also goes stale.
   *Resolution:* Done; both are named in the doc.

8. **Spoofing and misleading counts are only partly analyzed.** The IP-controlled spoof is not exploitable for the `internal` class, since it needs the owner's exact address. It is exploitable the other way: a client that can set `x-real-ip` outside Railway can pick `unknown` and look human. This is an accepted-bias point and the doc should say so. `THUMBGATE_INTERNAL_IPS` is evaluated at click time. Changing it later does not retag old sessions, and a dynamic home IP reassigned to someone else would tag a stranger as `internal`. Recommend a note in the doc, and include an expiry or review date for that env var.
   *Resolution:* Added to Accepted trade-offs (spoofing outside Railway, no retagging, reassigned dynamic IPs, owner reviews the variable when their address changes).

## Nit

9. Privacy: the choice not to store the raw IP is sound. State explicitly that `internal` and `datacenter` labels are inferences about an individual's network, and that `THUMBGATE_INTERNAL_IPS` holds personal IPs only in Railway env, never in the repo or tests. *Resolution:* stated.
10. The doc's own sample test uses `160.79.106.146`, the real observed address, in a committed test. Prefer a documentation-range example for the committed fixture. The boundary tests at `.104.0`, `.111.255` and `.112.0` are good. *Resolution:* fixtures use 203.0.113.x and range boundaries.
11. Step 2 says `buildClickMetadata` takes `env`, but the function currently has no such parameter. `admit` must pass `env` through, since `createHumanGate` has it in scope. Spell that out. *Resolution:* spelled out.
12. The Anthropic range claim ("published outbound range for Claude browsing") has no link. Add the source URL, per the Alternatives Rule's own insistence on linked evidence. *Resolution:* link added.
13. The "deferred" OpenAI and other agent ranges are not tracked anywhere. Link an issue. *Resolution:* not done in the doc; noted as deferred with a one-line way to add them.

Verdict: GO
