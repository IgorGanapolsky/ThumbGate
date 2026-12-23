---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-23-checkout-visit-facts.md
doc_sha256: 294004f8d745382ea868b3929d2b6469e6779ef066f2664cb2cb5b48b50c19ba
reviewer_run: a32f1bc6a08132dcf
verdict: GO
blockers: 0
---

A new subagent running the vendored `comprehension.md` persona read the first committed text only. It could paraphrase every section, so there were no Blockers. Findings, and how each was handled in the revised doc:

1. **Major. "Bucket sums do not change" reads as false**, and the buckets are never listed. *Resolved:* Plan step 5 lists the buckets, says which one shrinks, and says every session lands in exactly one.
2. **Major. What happens to a paid session in `classifySession` is not stated.** *Resolved:* completed sessions skip the new rule.
3. **Major. The table note says malformed gives `unknown`, but an unparseable `Signature-Agent` gives `other`.** *Resolved:* the exception and its reason follow the table.
4. **Major. What "placed" means, and what improves, is unclear.** *Resolved:* Problem lists the labels and counts; Goals says an ordinary shopper still gets `person_or_agent` and past checkouts cannot be improved.
5. **Major. An empty referrer is stored as `no`, so the absence of a signal counts as evidence.** *Resolved:* Plan step 1 says so and the trade-off names it; the resulting label is medium confidence.
6. **Major. Whether opt-out covers the older click tags is not stated.** *Resolved:* it covers only the five new facts, and the privacy bullet is worded the same way.
7. **Nits 7 to 14** (ambiguous "`visitAgent` set", the undescribed `ipClass` rule, the approved scope, the names of the existing keys, "under 45" against 50, the confirm page and routes, no link for `Signature-Agent`, verification when no checkout arrives and rollback). *Resolved* in the text.
