---
"thumbgate": patch
---

One-click checkout no longer sends buyers back to the page with "Your connection changed". The checkout click token is no longer tied to the IP address that fetched it, so IPv4/IPv6 and wifi/cellular switches between the click and the Stripe redirect no longer refuse the click. Browser-class user agent, single use, 2-minute expiry, per-IP burst limit and the site ceiling all still apply.
