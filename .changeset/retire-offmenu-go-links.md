---
"thumbgate": patch
---

`/go/playbook-999`, `/go/playbook-10` and `/go/bundle-49` now answer 410 with a pointer to `/pricing`, like the other retired offers. These one-time offers were never on `/pricing`, never had a paid checkout, and their Stripe Payment Links are deactivated.
