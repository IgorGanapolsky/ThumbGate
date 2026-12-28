---
"thumbgate": patch
---

The hosted billing summary now logs one line when it takes 2 seconds or more, split into Stripe reconcile, Stripe session depth and local ledgers, so the cause of a slow summary can be read from production logs. No numbers change.
