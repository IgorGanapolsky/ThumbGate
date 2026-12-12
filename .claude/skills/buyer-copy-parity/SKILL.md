---
name: buyer-copy-parity
description: >
  Make the words a buyer reads on Stripe's own pages (product name, description,
  link, image, statement descriptor) match /pricing and pass claim-calibration.
  Use whenever pricing, plan features or product claims change, when running
  stripe-funnel-audit, and before any launch post that sends people to checkout.
  The agent fixes drift itself through the Stripe connector; no need to ask.
---

# Buyer copy parity

The last screen before payment is Stripe's hosted page, and its text comes
from the Stripe product object, not from this repo. No test, docs-drift check
or `surface-parity-check` sees it, so it drifts.

What it found on 2026-12-11: the Pro product was titled "ThumbGate Pro — Stop
burning tokens on the same AI mistake" and promised "Your agent never repeats
the same failure twice", while the site says learned rules warn by default and
catch only some rewordings. Its link pointed at thumbgate.com, a blank page.
Fixed in place the same day; a new Stripe product name also splits funnel
reports (old sessions keep the old name), so note renames in the PR.

## Steps

1. Get ThumbGate's live price and product ids from `curl -s https://thumbgate.ai/health`
   (`checks.checkoutPrices.prices[].product`). If `checks.checkoutPrices.status`
   is `unchecked` there is no `prices` array yet: stop and retry later rather
   than guessing ids from product names. Only touch those products. The Stripe
   account also holds other projects' products; never edit or archive those.
2. Read each product with `stripe_api_read` `GetProductsId`. Compare against
   `https://thumbgate.ai/pricing` and the `/checkout/pro` page:
   - `name` is the plan name used on /pricing ("ThumbGate Pro", "ThumbGate Team").
     `scripts/stripe-sync-product-images.js` matches products by the
     `^ThumbGate Pro\b` style prefix, so keep that prefix.
   - `description` says only what /pricing says the plan gives. Run
     `claim-calibration` on it: no "never", "always", "every failure", no
     savings or token numbers the site does not show with evidence.
   - `url` is `https://thumbgate.ai` (check it returns the site, not a blank page).
   - `images` uses the branded icon from `public/assets/brand/`.
3. Fix drift with `stripe_api_write` `PostProductsId` (name, description, url).
   This is reversible and is the agent's call: do it, do not ask.
   Never change prices, amounts, tax codes or `active` without Igor's word:
   those change what people are charged.
4. Prove it: open `/checkout/pro` in Playwright with `devices['iPhone 14']`,
   click through to `checkout.stripe.com`, and quote the product line the page
   shows. Stop at the card form; never pay.
5. Report the before and after text and the receipt (product id and `updated`
   timestamp from the write response).
