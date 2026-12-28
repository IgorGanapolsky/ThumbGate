# Concepts brief: count converted trials once

Written from the repository and a local repro (2026-12-23). Nobody was there to answer questions, so the assumptions are stated here.

## What is wrong
Reproduced with the real webhook handler and summary functions, a fake Stripe client and temp ledgers:

| Case | Charged | Public paid orders | Summary external | Summary paid orders |
| --- | --- | --- | --- | --- |
| Team trial converts (2 seats) | $48 | 0 | 0 | 0 |
| Pro trial converts | $19 | 0 | 1 | 1 |
| Team paid at checkout | $48 | 1 | 0 | 1 |
| Pro paid at checkout | $19 | 1 | 1 | 2 ($38 booked) |

## Idea
Fix the three causes where the figures are read. Change no stored row, no access rule, no price and no Stripe account setting.

## Assumptions
- An "order" in these figures is a purchase, not every renewal. A converted trial is one order, dated when the money arrived.
- The Stripe account sells only ThumbGate subscriptions and packs.
- No new webhook event subscription, because that is an account setting.
