# Concepts brief: five visit facts on each checkout

The owner approved the data collection itself on 2026-12-23, as worded under "Concept". No one was available to answer the Elephant's smaller questions, so those answers come from the repository and are assumptions.

## Why
Of 88 ThumbGate checkouts opened since 2026-11-19, none paid, and 47 cannot be told apart as a person, an AI agent or a script from what Stripe holds today. The missing evidence exists only at the moment of the click.

## Concept
At each checkout, record five facts: whether the browser says it is automated, whether it runs without a screen, which AI company's agent signed the request, whether the visitor clicked through from our site, and rough seconds to the click. They stay with the checkout in Stripe. Do-not-track visitors are skipped.

## Assumptions
- Tag, never block: an AI agent may be buying for a person.
- Coarse values only (yes, no, a company name, a time band). No address, id, fingerprint or raw header is added.
- "Stay in Stripe" means the facts are not copied to our own funnel log, telemetry, Google Analytics, PostHog or Plausible.
- "Do not track" means either Global Privacy Control or Do Not Track.
- An agent's signature is recorded as a claim. Checking it cryptographically is a later change.

## Out of scope
Blocking or challenging anyone, Cloudflare Turnstile, verifying Web Bot Auth signatures, changing prices or the checkout page's wording.
