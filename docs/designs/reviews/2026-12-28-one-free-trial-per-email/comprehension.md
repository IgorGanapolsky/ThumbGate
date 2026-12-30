---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-28-one-free-trial-per-email.md
doc_sha256: 92708ccfa727e4aead3a6ba74a6cfe50cbcecbec4e5c8963c263fa6a2321e026
reviewer_run: a576f08ec6e61f6a5
verdict: GO
blockers: 0
---

# Comprehension review (second round)

An earlier round (run af3fc31cba2430417, text 52fcb2d6) said NO-GO with 2 blockers, both
caused by counting old disabled keys as used trials and assuming pages honored trial=0.
The design was rewritten and this fresh reviewer read the new text.

## Findings and how each was resolved

- Major: a concurrent refusal was not described. Resolved: the two-caller rule and its test were added.
- Major: the concurrency table row was unclear. Resolved: rewritten.
- Major: the end-to-end orders were not numbered. Resolved: numbered.
- Major: it did not say who implements trial '0'. Resolved: buildCheckoutSessionPayload is named.
- Major: how a key is issued after a failed cancel was unclear. Resolved: provisionApiKey is called again without the free-trial mark.
- Major: Google sign-in was mentioned without explanation. Resolved: explained where keys are disabled.
- Nits: Team wording in the pay-now email, the meaning of "session", undefined terms, /checkout/pro serving
  both plans, the hash used to undo a refusal, and the merge tool. Resolved in the text or listed under limits.
