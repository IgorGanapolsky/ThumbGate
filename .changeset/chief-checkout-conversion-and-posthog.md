---
"thumbgate": patch
---

Checkout conversion and PostHog funnel: on /checkout/pro the Pay button now sits right under the Pro description, a short "Cancel anytime · 7-day full refund · Instant Pro key" line sits under the button, and the monthly/annual switch moves below it. Adds consented PostHog funnel steps pricing_viewed, checkout_cta_clicked and checkout_stripe_redirect on public pages, pilot_requested after a stored pilot request, and a server-side checkout_completed alongside stripe_paid for each newly recorded live paid Checkout session. /checkout/pro and /success stay excluded from browser PostHog, and no UTM values are sent.
