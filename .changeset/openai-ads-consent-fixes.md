---
"thumbgate": patch
---

OpenAI Ads measurement follow-up: nothing is requested from OpenAI until the visitor taps Allow (the SDK is no longer loaded up front), Global Privacy Control and Do Not Track now override a stored Allow, a purchase is reported only when the visitor opted in (ad references present), the reported source URL has no query string, owner email aliases such as `owner+ads@host` are excluded, and the Stripe webhook calls the reporter once instead of twice.
