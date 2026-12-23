# Concepts brief: Pro 14-day card trial

Autonomous run, assumptions answered from the repo and the 2026-12-21 revenue numbers (no one was available to answer).

- Goal: first paying customer. 38 Pro Stripe checkouts started in 30 days, 0 paid.
- Idea: reuse the Team card-trial mechanism (`teamTrial`) for Pro: $0 today, 14 days, charged on day 14.
- Source ideas: Schematic matrix and testability, Chargebee hybrid, Pricing.io forecastable bills, NFX no free pilots.
- Not building: new Stripe prices, usage meters, an Enterprise tier, the CLI upgrade line (follow-up PR).
- Assumption: webhook and key provisioning already handle `no_payment_required` subscription sessions (Team proves it).
- Risk: day-14 surprise charge; opt-out lever `THUMBGATE_PRO_TRIAL=0`.
