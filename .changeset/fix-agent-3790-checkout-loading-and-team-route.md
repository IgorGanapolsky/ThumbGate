---
"thumbgate": patch
---

Prevent `site-funnel.js` from hijacking Team seat-picker links (`/checkout/pro?plan_id=team`) into Pro checkout, show `Opening Stripe...` loading feedback (with `pageshow`/fallback label restoration) across all checkout buttons, and clarify Pro key timing on `/checkout/pro` (AGENT-3790).
