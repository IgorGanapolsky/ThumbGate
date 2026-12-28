---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-28-one-free-trial-per-email.md
doc_sha256: 81ced84351b7292bfe046322dc3dc907287c39118f96f2f2cbd72926c39d0edf
reviewer_run: a9068d9903dafa27e
verdict: GO
blockers: 0
---

# Implementation readiness review

An earlier readiness run (a7b848820fdbf35a2, text c3e4842d) said NO-GO with 1 blocker: the planned
email wording change breaks assertions in tests/billing.test.js and tests/mailer.test.js that were
not in the file list. Both files and the new wording were added, and this fresh reviewer read the
final text. It confirmed the earlier blockers and majors are resolved and found no other test the
change would break. Blockers: none. Majors: none.

## Nits and how each is handled in the build

- Pay-now email condition must also require planId pro or team, so credit packs are untouched
  (step 8 of the Plan already says so). Built that way.
- Two callers with a slow cancel: the fallback call can return subscription_cancelled, and the webhook
  would then write paid rows. Built to treat that result as a refusal too.
- Stripe's own subscription.deleted event still records a customer revocation after our cancel.
  Harmless: checkout passes no existing customer.
- No listed test for a key issued first by Google sign-in, or for the refused webhook's action and
  no-email result. Both added to the new test file.
- eventCreatedAt is the current time in seconds, and trial is read from the body only.
