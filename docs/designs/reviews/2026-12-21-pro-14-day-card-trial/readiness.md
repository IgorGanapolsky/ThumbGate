---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-21-pro-14-day-card-trial.md
doc_sha256: ab1ca90bbf9fa38a94439ad12118e26947b638474ccc16b83f421a9b7a41d562
reviewer_run: aca2e0390d5b10e6b
verdict: GO
blockers: 0
---

Reviewer output, copied as received. The author's responses are at the end, separate from the reviewer text.

IMPLEMENTATION READINESS REVIEW (Mode: REVIEW)
Target: /home/user/ThumbGate/docs/designs/2026-12-21-pro-14-day-card-trial.md
Standard: /home/user/ThumbGate/vendor/elephant-goldfish-model/resources/document_standards/implementation-readiness-standard.md
Code checked: /home/user/ThumbGate/scripts/billing.js (lines 638-710, 4119-4183 and the call-site greps) and /home/user/ThumbGate/src/api/server.js (lines 3364-3388, 3559 and 3569). I did not read public/pricing.html, scripts/revenue-observability-doctor.js or the test files, so the doc's claims about them are unverified.
Adversarial report: /home/user/ThumbGate/docs/designs/reviews/2026-12-21-pro-14-day-card-trial/adversarial.md. It has 0 Blockers and 6 Majors.

SECTION 1. DOC VS CODE

These match:
- `proTrial` and `proTrialKilled` (billing.js 4129-4130) match the doc. The conditions are: not a pack, plan is pro, `THUMBGATE_PRO_TRIAL` not `0`, and the `trial` flag not `0`, `false` or `no`.
- `shouldStartTrial` excludes a killed Pro session (4131), so the env var is authoritative.
- `trial_period_days` is forced to 14 for Pro (4140).
- `missing_payment_method: 'cancel'` is set for `teamTrial || proTrial` (4169).
- `payment_method_collection: 'always'` is set (4168).
- The submit text names the monthly or annual price and the day-14 charge (4177), with a pay-now fallback (4178).
- `computeTrialEndAt` returns 14 days for team, and for pro when the session is realTrial (638-652).
- `buildTrialActivationEmail` takes `trialing` (655).
- The three call sites pass `session.payment_status === 'no_payment_required'` (4238, 4316, 4942). Line 899 forwards `params.trialing` on the send path.
- The visible text body now carries the day-14 charge and cancel sentence (683).
- server.js reads `THUMBGATE_PRO_TRIAL` for the annual label (3373), the monthly label (3386) and `cta-reassure` (3569), each with pay-now fallback.

FINDINGS

1. Severity: Major
Scope: doc "Detailed Implementation Plan" step 4 (Tests), and the Adversarial Major 2 fix at billing.js 4140.
Finding: Adversarial Major 2 asked for a test that metadata `trialDays=30` cannot lengthen a Pro trial. The doc's test list omits it. It also omits tests for the other adversarial fixes:
- the email text body contains the charge and cancel sentence;
- the email with `trialing:false` says 7-day;
- `computeTrialEndAt` falls back to 14 days only for a `no_payment_required` Pro session.
An implementer or reviewer cannot tell from the doc that these cases are required.
Guidance: Add these assertions to step 4 by name.

2. Severity: Major
Scope: doc "Files" and "Copy" section, and server.js 3359-3387 and 3559.
Finding: The author response says the interstitial blurb no longer says "right after payment". That is true only for the monthly branch (3378). The annual branch (3364-3374) has no `blurb`, so it falls back to the default at 3559: "Your Pro key appears on the next screen right after payment." That is stale for a $0-today annual trial and contradicts the label. Step 2 of the plan also lists only `ctaLabel` and `cta-reassure`, not the blurb, so the doc does not tell the implementer about the blurb change.
Guidance: Change the 3559 fallback (or add an annual `blurb`). Add the blurb to step 2 and add a test for the annual page.

3. Severity: Major
Scope: doc "Rollout and rollback" trade-off (a), (c) and (d), and the Adversarial Major 3.
Finding: This was not changed in the doc and is recorded only as an accepted trade-off. A recorded trade-off meets the resolution criterion, so I do not escalate it. Remaining gaps:
- The follow-up PR for `invoice.payment_failed` has no owner or date.
- The Stripe retry window is not stated, so "up to 21 days" understates the worst case (trade-off (a) does imply a longer one).
- The 10-to-1 revisit trigger has no named monitor.
Guidance: This does not block implementation. Add the retry-window number and a named check.

4. Severity: Nit
Scope: doc step 1 and billing.js 664.
Finding: The doc says the email uses 14-day Pro wording "only for a trialing Pro session". The code uses `trialing !== false`, so an omitted `trialing` also gets the trial wording. `computeTrialEndAt` also treats an undefined `payment_status` as a trial (640), which the doc describes as "only when the session is `no_payment_required`". The author left this unchanged (Adversarial Nit 8).
Guidance: Either change the code to `trialing === true` or reword the doc to say "unless `trialing` is explicitly false".

5. Severity: Nit
Scope: billing.js 666 and 683, and Adversarial Nit 7.
Finding: The email copy tells buyers to cancel from the "billing link in your dashboard". The author did not verify that the link exists. The preheader also still carries the same sentence.
Guidance: Confirm the dashboard billing link exists, or name the actual cancel path. This is an operator check.

6. Severity: Nit
Scope: doc "Detailed Implementation Plan" step 1.
Finding: Step 1 is one dense paragraph. It names the symbols but gives no line anchors. A fresh engineer can still follow it, because the symbol names are exact and the file list is exact. The doc's file list is repository-relative and complete for the protected file, so the write allowlist is satisfied. The plan has no explicit phases or checkpoints. This is acceptable for a change this small.
Guidance: Optionally split step 1 into per-function bullets.

ADVERSARIAL REPORT RESOLUTION
- Blocker (round 1: `THUMBGATE_PRO_TRIAL=0` left the page promising "$0 today" while Stripe charged now): resolved in code. The label, reassurance, submit text and email all follow the variable (server.js 3373, 3386, 3569; billing.js 4130-4131, 4176-4178, 664). Round 2 found 0 Blockers.
- Major 1 (email charge disclosure): resolved in the text body (683). The HTML visible body is unchanged and carries it only in the preheader. This is a partial resolution that the author disclosed.
- Major 2 (metadata trial length): resolved in code (4140). The test is missing from the doc (finding 1 above).
- Major 3 (key lifecycle after a failed charge, unbounded retry window): recorded as an accepted trade-off (a), (c) and (d) with an undated follow-up (finding 3 above).
- Major 4 (thin evidence, benchmark): resolved in the doc. The benchmark is labelled an unverified Team figure. Conversion is the primary metric. A kill criterion is stated.
- Major 5 (process, review is retroactive): resolved by the Status line, which says so and says the findings changed the code.
- Major 6 (terms and blurb): resolved for `/terms` (read, no edit needed). Partially resolved for the blurb (finding 2 above, annual branch).
- Nits 7 and 8: not changed (findings 4 and 5 above). They are Nits only.

Summary: No Blocker. Three Majors remain, two of which are cheap to fix before merge: the annual blurb, and the missing tests for the adversarial fixes.

VERDICT: GO

## Author's responses (written by the author, not the reviewer)

After this review, in code and tests only (the doc was not edited, so this report still matches its hash): the annual interstitial blurb fallback in `src/api/server.js` no longer says "right after payment"; `tests/billing.test.js` now has a test that metadata `trial_days=30` leaves a Pro trial at 14 days and that the email text states the day-14 charge for a trialing session and not for a pay-now one. Not changed: the `computeTrialEndAt` test (the fallback is exercised through the email and payload tests only), the dated follow-up and retry-window number for `invoice.payment_failed`, the `trialing !== false` default, and the billing-link check.
