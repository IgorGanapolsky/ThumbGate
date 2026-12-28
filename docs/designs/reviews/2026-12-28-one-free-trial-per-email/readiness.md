---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-28-one-free-trial-per-email.md
doc_sha256: 5a1f86dd1ffbefe5cc78c3fa15821958035f7d463aa11c287855e71eff28b111
reviewer_run: ae3f55993f3e561f2
verdict: GO
blockers: 0
---

# Implementation readiness review

History: a7b848820fdbf35a2 said NO-GO (1 blocker: two test files with changed email wording were not
listed). a9068d9903dafa27e said GO on the one-trial-per-address text. a9e39d48022f5b14a said GO on the
first per-plan text with two majors: the pay button's form post was untested, and a refused buyer who
closes the tab hears nothing. The first was fixed with a test that fails when `trial` is dropped from the
allowed form fields; the second is listed under Limits. This fresh reviewer read the final text.

Blockers: none. Majors: none.

## Nits (open, accepted for this change)

1. The doc says `trial` is added to the key list in `renderProCycleSwitch`; the code sets `trial=0`
   outside that list, which is right (the list is skipped for bot-classified requests). The code wins.
2. Replaying a refused order with the off switch on, or the hash deleted, takes the
   `subscription_cancelled` path: the webhook writes $0 paid rows and the success page says the key was
   replaced, with no pay-now link. No key and no charge.
3. The off switch also skips recording, so a trial started while it is off can be repeated once. Stripe's
   submit text still names the limit while it is off.
4. Only the subscription's `default_payment_method` counts as "a card already added".
5. The end-to-end check's plans (all Pro) and its stand-in Stripe settings are not spelled out.
6. `package.json` and the changeset have no phase of their own.

## Earlier adversarial review

The first-round blocker (a replay disabling a legitimate key) and the second-round major (a double
cancel read as a failure) are resolved in the doc and the code. The reviewer noted that the adversarial
file's step numbers no longer match the doc and that it predates the per-plan change.
