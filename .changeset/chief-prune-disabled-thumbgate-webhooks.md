---
"thumbgate": patch
---

Stripe webhook rotation now deletes only already-disabled ThumbGate billing or legacy webhook endpoints before creating the replacement, freeing Stripe's 16-endpoint cap. Enabled endpoints and unrelated URLs are never deleted, and dry runs list wouldDeleteEndpointIds without deleting.
