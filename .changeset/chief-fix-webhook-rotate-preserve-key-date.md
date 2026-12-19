---
"thumbgate": patch
---

Stop the Stripe webhook secret rotation script from overwriting STRIPE_SECRET_KEY_ROTATED_AT with the STRIPE_SECRET_KEY secret's updated_at, so a webhook rotation no longer makes the deploy policy treat the API key as stale.
