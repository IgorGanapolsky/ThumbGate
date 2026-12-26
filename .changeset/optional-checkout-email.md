---
"thumbgate": patch
---

Checkout: add an optional email field next to Get Pro on the pricing page and on the /checkout/pro confirm page. A filled, valid email is passed to Stripe so the buyer doesn't type it twice; blank or malformed values are dropped and the click goes to Stripe exactly as before. Nothing sends email.
