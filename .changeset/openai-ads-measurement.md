---
"thumbgate": patch
---

OpenAI Ads measurement for thumbgate.ai (AGENT-3841), off until `OPENAI_ADS_PIXEL_ID` and `OPENAI_ADS_CAPI_KEY` are both set. An opt-in banner (shown only to visitors who arrive with an ad click reference) gates OpenAI's pixel on the home, pricing, how-it-works and checkout pages. A Pay press carries the ad references into Stripe Checkout metadata, and a live `checkout.session.completed` sends one Conversions API event (order id, plan, amount; no email, name or phone) that never blocks the webhook. Synthetic browsers, Stripe test mode and owner purchases are excluded, the CSP allows only OpenAI's two measurement hosts, and the privacy page explains the two cookies and how to opt out.
