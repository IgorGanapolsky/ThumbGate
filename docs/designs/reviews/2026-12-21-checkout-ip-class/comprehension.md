---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-21-checkout-ip-class.md
doc_sha256: d440acb029188a210d3bc5bc22820debe1f7cee59157348d5d2c1ea98839105f
reviewer_run: ab9e11c2a477441e1
verdict: GO
blockers: 0
---

Reviewer output (round 1, text of the first committed revision), followed by how each finding was handled in the revised doc.

**What this proposes**
Stripe checkout sessions are currently tagged only by user-agent class (`uaClass`). Agent and test traffic therefore shows up as "human" and inflates `nonCrawlerStarted`. The change adds a second tag, `metadata.ipClass`, derived from the caller's IPv4. The classes are `internal` (owner IPs from env var `THUMBGATE_INTERNAL_IPS`, checked first), `agent` (160.79.104.0/21), `datacenter` (20.0.0.0/8) and `unknown` (everything else, including IPv6 and malformed input). The tag is written into Stripe metadata through the gate (`buildClickMetadata`) and `CLICK_METADATA_KEYS`. The session counter then excludes `agent`, `datacenter` and `internal` sessions. Nothing is ever blocked. Going forward, "real checkout starts" means `ipClass = unknown` and `uaClass = browser`. Older sessions are reported as unverifiable.

I could paraphrase every section, so there are no Blockers.

**Findings**

1. **Major. Plan step 4 vs Detailed step 4: ordering of the new check is unclear.** Plan 4 says the new returns come "before the `uaClass` check". Detailed 4 says "after the `internal_audit` and QA-tag checks". Neither check is described anywhere in the doc, so the reader cannot tell what they return or whether `internal_audit`/QA sessions are already `internal`. The doc also never says whether `internal` is already an existing bucket in `excluded`. Please state the existing bucket list and the exact order of checks.
   *Resolution:* Plan step 4 now lists the existing order (`internal`, `human`, `bot`, `unknownUa`, `unclassified`) and places the new branches after the existing `internal` checks and before the `uaClass` check.

2. **Major. `clientIpKey` is never defined.** The doc says it returns "the caller's IP", but it is called a "key" and can return the sentinel `no-ip`. If the key is hashed, truncated, an IPv6 prefix or a normalised form, `classifyIp` would silently return `unknown` for everything. The doc does not say where the address comes from. Behind Railway it could be a proxy or `X-Forwarded-For` header, and it may not be trustworthy. That matters because the whole fix depends on this value.
   *Resolution:* Plan now defines `clientIpKey` (plain string; `x-real-ip` behind Railway, socket address elsewhere, `no-ip` otherwise; not hashed). Values that are not a dotted IPv4 become the new class `unparsed`, which is never counted as a verified start.

3. **Major. The problem statement mixes sessions, clicks and Pay clicks without relating them.** It cites "38 Pro/Team checkout sessions" and "0 payment attempts". It then cites "14 clicks on Pay in the last week" from logs. It says "Every one of those sessions carries `uaClass = browser`". "Those" is ambiguous: the 38 sessions, or the 14 clicks? It is not stated whether a session is created at the Pay click, or earlier. It does not say how many of the 38 sessions the planned tag would have excluded. "None looked like a buyer" covers only the 14 clicks, and the other 24 sessions are unexplained. The motivation and the expected effect on the headline number are therefore not quantified.
   *Resolution:* Accepted as a limit. A session is created only at the admitted Pay click (`createCheckoutSession` refuses without `humanClick.admitted`), now stated in Plan step 3. Logs are kept 7 days, so only the 14 clicks of the last week can be attributed; the other sessions are reported as unverified, not as human.

4. **Major. "Missing value becomes `unknown`" conflicts with the reporting rule.** Plan step 3 says a missing `ipClass` is written as the word `unknown`. The reporting rule counts `ipClass = unknown` plus `uaClass = browser` as "real checkout starts". A session created by any path that bypasses the gate or fails to compute the value would be counted as real. The same applies to `no-ip` and to IPv6 callers. The doc itself says `unknown` "does not prove a person", yet the reporting rule treats it as one. Say how a post-change session with a missing tag is distinguished from a pre-change one, or whether the case cannot occur.
   *Resolution:* Gate bypass cannot occur (see 3). Sessions with `uaClass = browser` and no `ipClass` are the new bucket `noIpClass`, never human. `no-ip`, IPv6 and malformed values are `unparsed`. The rule is renamed "not known non-human (unverified)" and described as an upper bound.

5. **Major. Verification does not check that the classification works.** Detailed step 7 confirms only that a new Stripe session carries `metadata.ipClass`. Nothing confirms that real traffic yields the expected class, or that the key from finding 2 is classifiable. If it is not, everything would be tagged `unknown` and verification would still pass. Please add a check, such as a known-agent-IP request in staging or a log sample of class distribution.
   *Resolution:* Detailed step 7 now compares each new session's `ipClass` with the source address in the Railway log, and treats all-`unparsed` as a defect.

6. **Nit. Project terms used without definition.** `admit`, "tokens and limits", `nonCrawlerStarted`, `CLICK_METADATA_KEYS`, and "Pay". None is defined inline or linked. The brief link in the header is the only pointer. A two-line glossary or a link to the gate's documentation would make the doc self-contained.
   *Resolution:* A vocabulary paragraph opens the Plan.

7. **Nit. `THUMBGATE_INTERNAL_IPS` lacks operational context.** The doc does not say who sets it, where (Railway variables?), what the initial value is, or how often it needs updating. Owner and test IPs are likely dynamic, so an unset or stale value means `internal` traffic is never excluded. The doc does not mention this.
   *Resolution:* Plan step 1 says it is set by the owner in Railway variables, unset by default, evaluated at click time; Accepted trade-offs covers dynamic IPs.

8. **Nit. Range sources are not linked.** The constant array has a `source` field, but the doc gives no URL for Anthropic's published range. It also gives none for the claim that 20.0.0.0/8 is Azure. "An address in Anthropic's published range" and "Microsoft Azure address" are asserted without a citation, and "published range" is not linked.
   *Resolution:* Source URLs and an as-of date were added; the Azure block was narrowed to the observed 20.14.0.0/16.

9. **Nit. The "Accepted trade-offs" section omits one consequence.** Reports will exclude real Azure-hosted corporate buyers. That is stated. It does not mention the reverse risk, that only static ranges cover agents. Agents outside 160.79.104.0/21 or on IPv6 are counted as real. Nothing says how that undercount will be noticed.
   *Resolution:* Added to Accepted trade-offs; the number is described as an upper bound on buyers.

Verdict: GO
