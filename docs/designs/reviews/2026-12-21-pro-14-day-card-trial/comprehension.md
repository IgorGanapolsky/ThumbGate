---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-21-pro-14-day-card-trial.md
doc_sha256: e93369c2a4e97375876791dd9049a24c12f2d72e9c06c359e2b97aed741b4d2e
reviewer_run: a4f8f6d02dab5c6f9
verdict: GO
blockers: 0
---

Reviewer output, copied as received (round 2). Round 1 (run af376f39508f3ec1c) was NO-GO on one Blocker (the definition of "paid" contradicted the kill criterion); the doc was revised and this round read the revision with the hash above. The author's responses are in the section at the end, separate from the reviewer text.

**Comprehension review: `docs/designs/2026-12-21-pro-14-day-card-trial.md`**

I read only this doc and the persona file. I did not check any code.

## What this proposes

Pro checkout currently asks for $19 up front. 38 Pro Stripe checkouts were started in 30 days and 0 buyers paid. The doc guesses that paying first is the barrier. It proposes a 14-day card trial for Pro. The buyer enters a card, pays $0 today, and is charged $19/month or $149/year on day 14 unless they cancel. This copies what Team checkout already does.

The change has four parts:
- In `scripts/billing.js`, add a `proTrial` flag beside `teamTrial` that sets `trial_period_days = 14`.
- Change the button and reassurance copy on `/checkout/pro` and `/pricing`.
- Reuse the existing Stripe prices.
- Keep a kill switch, the Railway environment variable `THUMBGATE_PRO_TRIAL=0`.

The doc also borrows packaging ideas from four pricing sources (Schematic, Chargebee, Pricing.io, NFX). Its conclusions are flat pricing with no usage meter, and no Enterprise tier until the features ship. Success is trials started per 100 `/checkout/pro` views. If fewer than 3 of the first 20 trials convert, the trial is switched off.

## How the existing system works, per this document

- **Install and local trial.** A CLI install gives 7 days of full Pro locally with no card and no key.
- **Free and paid features.** Free users get local gates and the first 3 active learned rules. Pro adds unlimited learned rules, recall, lesson search and exports.
- **Team.** Team already runs a 14-day card trial. On `checkout.session.completed` with `payment_status` `no_payment_required`, the webhook provisions a license key and sets a trial end date. That date comes from Stripe's `trial_end`, or a 14-day fallback.
- **Pro today.** Pro checkout charges $19 immediately. It offers a 7-day refund and no trial.
- **Funnel.** Of 361 installs in 30 days, 78 reached a first block, and 1 of those came back. There were 12 human checkout views and 38 checkouts started.
- **Billing gaps.** The code has no `invoice.paid` or `invoice.payment_failed` handler.

My paraphrase of every section came out coherent. I found no section I could not paraphrase, so there are no Blockers.

## Findings

### Blocker
None.

### Major

1. **"Paid" is used in conflicting senses.**
   - Terms says "Paid always means converted, never trial started."
   - Plan item 2 says billing.js "already treats [`no_payment_required`] as paid for a subscription and provisions the key."
   - A reader cannot tell whether the code's "paid" is the doc's "paid". The doc's definition says it is not.
   - Use a different word for the code behavior, such as "treated as fulfilled".

2. **Three different "7-day" things are never separated.**
   - The 7-day local trial, the 7-day refund window and the "7-day wording" in the activation email all appear.
   - Rollback says the email "says the 7-day wording for sessions that were charged up front." That could mean the refund or the local trial.
   - The refund is also described as applying to "the first charge after the trial". The doc does not say whether it is 7 days from day 14 or from sign-up.
   - Name each one distinctly.

3. **The success metric does not match its baseline, and the kill criterion is hard to follow.**
   - The metric is trials started per 100 views. The baseline given is "38 checkouts started, 0 converted", which is a different quantity. The current trial-start baseline is simply 0 or undefined.
   - The numerator comes from "both Stripe and the checkout page beacon". The beacon is undefined, and nothing says what to do if the two disagree.
   - "30 days after the 20th trial start" and "trials started in the last 14 days of a window … excluded" use "window" without defining it. The reader cannot tell which trials count.
   - Conversion is read manually "in Stripe", with no owner or procedure.
   - There is no view-count target or success threshold, only the kill criterion.

4. **The kill criterion's next step contradicts the Alternatives.**
   - On failure the doc says "try a lower-priced first month next."
   - Alternatives rejects both "lower the price" and "a $1 trial or first month", because they still ask for payment at the step where buyers left.
   - It does not say how a lower-priced first month differs, or why it becomes acceptable after failure.

5. **Project-specific terms are undefined or only half-defined.**
   - "Team" is never defined as a tier beyond "$24 per seat", though the doc relies on it throughout.
   - "Igor" is never identified. I assume he is the owner, but a new reader would not know.
   - Undefined terms: "revenue run", "checkout page beacon", "Denied checks", "local capture", "exports", "credit pack", "PreToolUse gates", "Railway", "daily deploy" and "first_block".
   - Terms covers learned rules and recall in one compressed sentence. "Lesson search" and "recall" are not actually distinguished.
   - "Protected file this change edits" in Files does not say what makes `scripts/billing.js` protected, or what that implies, such as extra review.

6. **Internal inconsistency on `computeTrialEndAt`.**
   - Plan item 2 says it "reads Stripe's `trial_end`".
   - Trade-off (e) says it "mostly uses its 14-day fallback" because the subscription comes back as an id.
   - Detailed Plan step 1 adds a third rule: Pro gets 14 days only when the session is `no_payment_required`.
   - A reader cannot tell which path is normal. Item 2 should state the real behavior.

7. **Behavior of the kill switch for in-flight trials is unstated.**
   - Rollback says "Existing paid Pro subscriptions are untouched."
   - It does not cover users who are mid-trial when the variable flips, or a session already created before the flip. The "sessions that were charged up front" email branch implies the flip is read per session.
   - The doc should say that trialing subscriptions continue and are still charged on day 14.

### Nit

1. **`missing_payment_method: cancel` is unexplained.**
   - The doc never says what it does.
   - It is also unclear why it matters, given that `payment_method_collection` stays `always`.

2. **Stripe-side jargon is used without definition.** Examples are `proTrialKilled`, `shouldStartTrial`, `trial_settings` and `payment_method_collection`. The code-level plan is hard to follow for someone who does not know the billing code.

3. **The funnel comparison mixes windows.**
   - Problem compares 361 installs over 30 days with PostHog's 224 installs and 2 pricing views over 5 days. It concludes "most installers never see pricing."
   - It acknowledges the windows differ, but the inference still rests on mismatched data.
   - 38 started against 12 views is also called a hypothesis. This is honest, but the diagnosis then reads as stronger than it is.

4. **The "Status" line is confusing.**
   - It says the design was "written with the change (the code diff is small and was prototyped first; this review is run against it)."
   - Implementation appears to precede design approval, which is odd for a design doc. It does not say the code is not merged.

5. **Several Alternatives lean on unexplained claims.**
   - "Stripe refuses a discount together with the promotion-code box" is not explained.
   - NFX's "only high autonomy plus high attribution fits" is not explained.
   - "Pricing.io: buyers resist increases" is not in the Plan summary of that source.
   - "Card trial converts far better" cites the Team benchmark. The doc admits it is owner-supplied and not a Pro measurement, yet the 15% kill threshold is built on it.

6. **"Bounded by the $19 price" is asserted without reasoning.** The same applies to the "10 to 1" revisit threshold in trade-off (d). The doc does not say why 10 to 1 or what happens at that point.

7. **The Schematic matrix placement is dense.** It is a long sentence with no table. The "Detractors: nothing to cut" and "Add-ons not shipped, not listed" decisions are unmotivated. Add-ons is also defined in Terms as "niche, high value" without a link to the placement.

8. **The "Sources" parenthetical** in Terms is long and mixes source URLs with a benchmark citation. Move it to its own section.

**Verdict: GO.** There are no Blockers. Major items 1 to 7 should be fixed before approval to avoid confusing implementers and reviewers.

## Author's responses (written by the author, not the reviewer)

Not every Major was changed in the doc. Changed after this round, in the revision the readiness review reads: Status line rewritten; the Terms now name the three 7-day things and define Team and protected file; the success metric names conversion as primary and trials per 100 views as a leading signal; the lower-priced first month is stated as the next experiment only after this one fails; `missing_payment_method: cancel` is explained; the benchmark is labelled unverified. Not changed: the `computeTrialEndAt` description in Plan item 2 (Risk (e) and the Detailed Plan state the real behaviour), the in-flight trial behaviour on a kill-switch flip, the undefined project terms other than those named, and the Nits on jargon and density. These are accepted as non-blocking.
