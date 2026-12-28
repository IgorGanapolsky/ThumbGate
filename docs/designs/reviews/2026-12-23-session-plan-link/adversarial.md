---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-23-session-plan-link.md
doc_sha256: 6f50f98046dd764ec9479d1afeb10053aff444afbcd880ca842b14d4270913a6
reviewer_run: a43f2b9bc0e74e2c1
verdict: GO
blockers: 0
---

# Adversarial design review (Goldfish, round 3, doc plus code)

Earlier rounds, each by a different fresh reviewer, both said NO-GO:
- Round 1 rejected linking when a payment is started from a signed-in browser: whoever starts a payment need not be the one who pays or receives the key. The design dropped it. Its Majors led to one link per account, a lookup on every read, and the machine and first-block changes.
- Round 2 found that the page after payment returned the replacement of a replaced key, and that a machine approved from a key-only session outlived its key. Both are now part of the design. Its Majors led to clearer dashboard text, 409 on a failed link, naming the account in the request, and the stated limits on activation marks and the admin board.

Round 3 (this report) confirmed those changes in doc and code, tried to forge a link, link without the key and open another store by receipt email, and found no way. Blockers: none.

Majors and resolutions:
1. An open `/v1/events` stream survived a replaced key. Resolved: the credential is checked before each message and heartbeat, with a test.
2. "Never shows a replacement" had exceptions. Resolved: both are stated in "The link".
3. The note about who can read the data was missing beside the ordinary key box. Resolved: added there and in the linked note.
4. Any key holder can replace a key and leave the buyer without it. Recorded under Risks, with the support steps.

Nits taken: unlinking names the account; when `resolvePaidEntitlementForEmail` runs; what the admin pages read; Stripe's billing page address; a link to a used-up key. Verdict: GO.
