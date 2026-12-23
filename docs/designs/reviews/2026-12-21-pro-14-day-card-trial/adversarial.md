---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-21-pro-14-day-card-trial.md
doc_sha256: e93369c2a4e97375876791dd9049a24c12f2d72e9c06c359e2b97aed741b4d2e
reviewer_run: a96283ec0d5949a0f
verdict: GO
blockers: 0
---

Reviewer output, copied as received (round 2). Round 1 (run a7982ed39120eafe0) was NO-GO on one Blocker: THUMBGATE_PRO_TRIAL=0 left the checkout page promising "$0 today" while Stripe charged now. The code and doc were changed (the page, Stripe text and email now follow the variable, and it is authoritative for Pro) and this round read that revision with the hash above. The author's responses are at the end, separate from the reviewer text.

DESIGN CRITIC REVIEW (Mode: REVIEW)
Target: /home/user/ThumbGate/docs/designs/2026-12-21-pro-14-day-card-trial.md
Standard: /home/user/ThumbGate/vendor/elephant-goldfish-model/resources/document_standards/feature-spec-standard.md
Code checked: /home/user/ThumbGate/scripts/billing.js, /home/user/ThumbGate/src/api/server.js, /home/user/ThumbGate/public/pricing.html

Standard compliance: Problem, Goals/Non-Goals (item 5 "Not in this change" plus Alternatives), Architecture, Alternatives (10 options, each with a concrete reason) and Risks are all present. The Alternatives rule is met. No rejection is attributed to a maintainer without a link; "Igor's order" is a mandate, not a rejection rationale.

Claims that match the code:
- `proTrial` and `proTrialKilled` (billing.js 4127-4128) match the doc. The conditions are: not a pack, plan is pro, `THUMBGATE_PRO_TRIAL` is not `0`, and the `trial` flag is not `0`, `false` or `no`.
- `shouldStartTrial` excludes a killed Pro session, so the env var is authoritative for Pro (4129). The 14-day default and `missing_payment_method: cancel` are set as described (4139, 4166). `payment_method_collection: 'always'` is set.
- The submit text uses the monthly or annual price and says the card is charged on day 14 (4174).
- `computeTrialEndAt` uses 14 days for team, and for pro only when the session is `no_payment_required` or the status is undefined (638-652). It reads `subscription.trial_end` only when the subscription is an expanded object. Risk (e) is accurate.
- `buildTrialActivationEmail` takes `trialing`. All three call sites pass `session.payment_status === 'no_payment_required'` (4235, 4313, 4939).
- The webhook treats subscription plus `no_payment_required` as paid (2414, 2724, 4275, 4866).
- There is no `invoice.paid` or `invoice.payment_failed` handler. `customer.subscription.deleted` exists at line 5142.
- server.js reads `THUMBGATE_PRO_TRIAL` for the monthly label (3386), the annual label (3373) and the `cta-reassure` line (3569). Each falls back to pay-now wording on `0`.
- pricing.html is static and does not read the env var, as the rollback section says.

Findings

1. Severity: Major
Scope: doc "Rollout and rollback" (risks list), "Detailed Implementation Plan" step 1, and billing.js 655-701.
Finding: The doc says three times that the activation email states the day-14 charge ("the page, the Stripe text and the activation email all state it"). In the code, the day-14 charge sentence is only in `preheader`. That is a hidden inbox-preview div in the HTML part (line 705), and it is absent from the plain-text body (lines 680-701). The visible HTML and text bodies have no charge or cancel statement. The only email changes are the subject, headline and preheader. The mitigation for "an unmonitored day-14 charge may surprise a buyer" therefore does not hold for the email, and the Stripe reminder email is only an operator follow-up. The only reliable disclosures are the checkout page and the Stripe submit text.
Recommendation: Add a visible line to the text and HTML bodies, for example "Your card is charged $19 on day 14 unless you cancel", with the cancel path. Alternatively, correct the doc and state that the Stripe reminder setting is a launch precondition rather than a follow-up.

2. Severity: Major
Scope: billing.js 4117-4139, doc change item 1.
Finding: `explicitTrialDays` from checkout metadata (`trialDays`, `trial_days` and the like, capped at 30) takes precedence over the 14-day default. For Pro with `proTrial` true, a session carrying `trialDays=30` would start a 30-day trial. The submit text, the page copy and the email would still say 14 days, and `computeTrialEndAt` would fall back to 14. The doc never says whether those metadata fields can be caller-controlled on the public `/go/` routes. If they can, a buyer or bot can get a longer free Pro key than disclosed, and the disclosed charge date would be wrong.
Recommendation: State where `checkoutMetadata` comes from. For Pro, either force 14 when `proTrial` is true or whitelist the field, and add a test.

3. Severity: Major
Scope: doc "Rollout and rollback", trade-off (a), and the abuse risk.
Finding: Key lifecycle on a failed day-14 charge is accepted without a bound. The key stays valid through Stripe's retry window, which is typically days to weeks. The code has no `invoice.payment_failed` handler. A card that clears the trial authorization but fails at charge gets Pro for 14 days plus the retry window. Combined with the 7-day local trial (item c) and no per-card cap (item d), the effective free-use window is longer than "up to 21 days". The "follow-up PR" has no owner or date. The 10-to-1 revisit trigger (trial starts to conversions) is only checked when someone looks, and there is no named monitor or alert.
Recommendation: Add a dated follow-up or a dashboard check for trial starts against conversions. Say how many days Stripe retries are configured for. Correct "up to 21 days" to a worst case that includes the retry window.

4. Severity: Major
Scope: doc "Problem" and "Success metric".
Finding: The evidence for the core hypothesis is thin and the doc says so itself (38 started against 12 views, distinct buyers not separated). The "card trial converts 25 to 35 percent against 4 to 6 percent" benchmark is the owner-supplied Team figure, and the Alternatives section reuses it to reject the no-card option as if it were established fact ("converts far better"). The kill criterion of at least 3 of 20 is statistically very noisy. Success is measured in trial starts per 100 views, which can rise while revenue stays 0. Also, the claim of "0 paid" for 38 checkouts could be bots. The first-payment-is-the-barrier diagnosis is untested against a bot-heavy denominator.
Recommendation: Label the benchmark as an unverified Team figure in Alternatives. Make the primary metric trial-to-paid conversion, not trial starts. Specify bot filtering for the numerator (Stripe card-testing signals).

5. Severity: Major (process)
Scope: doc header ("design written with the change... prototyped first").
Finding: The design review policy in CLAUDE.md requires the Elephant brainstorm, the design doc and the Goldfish reviews before building a billing change of 20 or more lines. The doc admits the code was prototyped first, and the code is already in billing.js. This review is therefore retroactive. It is acceptable only if this review is treated as the gate and the findings above change the code.
Recommendation: Resolve findings 1 and 2 in the code before stamping GO. Do not describe the order as design-first.

6. Severity: Major
Scope: doc "Files" list and copy section.
Finding: Legal and policy surfaces are not covered. The doc keeps the "refund promise after the trial" and adds an auto-renewing trial. The `/terms` page, refund wording and any cancellation-disclosure language (auto-renewal consent rules differ by region) are not in the Files list or the verification steps. The interstitial's `blurb` (server.js 3378) still says "Your Pro key appears on the next screen right after payment". That is stale for a $0-today flow. The `choice-note` ("we refund your first payment within 7 days of the first charge") is consistent.
Recommendation: Add terms/refund copy review to Files. Update the blurb.

7. Severity: Nit
Scope: server.js 3569.
Finding: The `cta-reassure` copy says "Cancel before day 14 and pay nothing". That is true only if the buyer cancels in time. The page does not say how to cancel. The email preheader mentions a "dashboard billing link" that the doc never verifies exists.
Recommendation: Confirm the billing/cancel link exists and name it in the copy.

8. Severity: Nit
Scope: billing.js 664 and doc step 1.
Finding: `trialing !== false` means an undefined `trialing` on a Pro session is treated as a card trial. All current callers pass a boolean, but any future or external caller that omits it gets 14-day wording for a pay-now buyer. The doc says the email uses Pro wording "only for a trialing Pro session", which is slightly stronger than the code.
Recommendation: Default to `trialing === true`, or document the default.

9. Severity: Nit
Scope: doc Terms and Plan.
Finding: The Schematic matrix content is placed against shipped features, with SSO, SIEM and the other add-ons correctly kept off the page. The doc's matrix mapping is long relative to its bearing on this change (a trial flag). Terms such as "Pilot" and "Local trial" are well defined.
Recommendation: No action needed.

Verdict: NO-GO is not required by any Blocker. No Blocker found. The Major items, especially 1 and 2, should be fixed before the stamp.

GO

## Author's responses (written by the author, not the reviewer)

Changed after this round, in the revision the readiness review reads:
- Finding 1: the visible text body of the activation email now says the card is charged on day 14 unless the buyer cancels, and names the dashboard billing link (the HTML body still carries it only in the preheader; the HTML visible body is not changed).
- Finding 2: `scripts/billing.js` now forces 14 days for a Pro trial regardless of metadata trial-length fields.
- Finding 4: the benchmark is labelled an unverified Team figure and conversion is the primary metric.
- Finding 5: the Status line says the review is retroactive and that the code changed because of it.
- Finding 6: Files says `/terms` was read and needs no edit; the interstitial blurb no longer says "right after payment".

Not changed: Finding 3 (the dated follow-up for `invoice.payment_failed`, the Stripe retry window and a named monitor are not added; the doc records them as accepted trade-offs and a follow-up without a date), Nit 7 (the billing link is not verified here) and Nit 8 (`trialing` defaults to a trial when omitted; all current callers pass a boolean).
