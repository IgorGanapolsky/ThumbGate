---
"thumbgate": patch
---

Add fail-closed server-side checkout amount guards (`INVALID_CHECKOUT_AMOUNT`) to both `workers/src/billing.ts` and `scripts/billing.js` so invalid, zero, negative, or unresolved prices are rejected before calling Stripe Checkout.
