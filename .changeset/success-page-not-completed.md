---
"thumbgate": patch
---

The `/success` page now shows "Payment not completed" unless Stripe confirms the checkout session is paid. Bare visits, unknown or unpaid sessions and Stripe errors (logged as `verification_error`) no longer get the activation page, the key block or a GA purchase. HEAD requests return the not-completed headers.
