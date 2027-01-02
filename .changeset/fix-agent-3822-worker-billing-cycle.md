---
"thumbgate": patch
---

Honor validated `billing_cycle` (`monthly` or `annual`) in Cloudflare Worker Stripe checkout using `STRIPE_PRICE_ID_PRO_MONTHLY` and `STRIPE_PRICE_ID_PRO_ANNUAL` bindings and reject missing or unsupported cycles (AGENT-3822).
