---
"thumbgate": patch
---

Stop the 90-day calendar age of STRIPE_SECRET_KEY from blocking Railway deploys (#6637). Past 90 days the deploy policy now warns instead of failing, per the standing rule to rotate keys only on a confirmed leak. Missing, invalid, or future rotation timestamps, a missing key, and the calendar limits on the other deploy credentials still fail closed.

