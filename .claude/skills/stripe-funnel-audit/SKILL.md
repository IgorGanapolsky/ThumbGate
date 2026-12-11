---
name: stripe-funnel-audit
description: >
  Measure ThumbGate's real buying funnel from Stripe itself (sales, subscriptions,
  checkout sessions opened vs payment page loaded vs paid) plus npm downloads
  with release churn removed, and walk the live purchase path. Use when
  revenue-truth reports `Source: local-fallback` or a 401, when asked "is it
  selling", "why no sales", "is checkout broken", or before claiming any
  traffic or conversion number from a cloud session.
---

# Stripe funnel audit

`revenue-truth` is the first stop. In cloud sessions it usually ends at
`Source: local-fallback` because the operator key lives only on Igor's machine.
Do not stop there and do not ask Igor for the key: the Stripe connector reads
the same account directly. Run this skill instead and report what it measures.

## 0. Attribute before you total (the mistake this skill exists to prevent)

Stripe account `acct_1RNcJ1GGBpd520QY` ("ThumbGate") also sells Dayglass,
Mac YOLO Safeguards, Florida tax-deed packets and other offers. An unfiltered
`charges` or `checkout_sessions` total is the whole account, not ThumbGate.
On 2026-12-11 an agent reported account-wide charges as ThumbGate revenue and
had to correct itself the next turn. Every number you report must name the
product it covers, or say plainly that it is account-wide.

ThumbGate's live products: read `/health` (`checks.checkoutPrices.prices[]`)
for the active price ids and their product id, rather than matching product
names. If `checks.checkoutPrices.status` is `unchecked`, the `prices` array is
not there yet: retry later instead of guessing from names.

## 1. Sales and subscriptions (Stripe connector, `stripe_analytics`, livemode)

Run as `execute_query_run`, then `retrieve_query_run` until `succeeded`.
Column names below were verified on 2026-12-11; if one fails, read the table
with `retrieve_query_table` instead of guessing.

```sql
-- Succeeded charges with the product each one paid for
select c.created, c.amount, c.amount_refunded, c.description,
  (select max(p.name) from invoice_line_items il
     left join prices pr on pr.id = il.price_id
     left join products p on p.id = pr.product_id
   where il.invoice_id = c.invoice_id) as product
from charges c
where c.status = 'succeeded' and c.created >= timestamp '<start>'
order by c.created
```

```sql
-- ThumbGate subscriptions by status, joined to product through subscription items
select s.status, count(distinct s.id) as subs, max(s.created) as last_created
from subscriptions s
join subscription_items si on si.subscription_id = s.id
join prices pr on pr.id = si.price_id
where pr.product_id in ('<thumbgate product ids from /health>')
group by 1 order by 2 desc
```

Charges without an invoice (one-time Checkout payments) show `product` null:
read `description`, or join `checkout_sessions` → `checkout_line_items` on the
session's `payment_intent_id`.

## 2. Checkout funnel: separate people from machines

```sql
-- Sessions opened vs Stripe page actually loaded vs confirmed vs paid
select date_trunc('month', created_at) as month,
  coalesce(device_type, 'no_page_load') as device,
  count(*) as sessions, count(first_initialized_at) as page_loaded,
  count(first_confirmed_at) as confirmed, count(succeeded_at) as succeeded
from checkout_session_interactions
where created_at >= timestamp '<start>'
group by 1, 2 order by 1, 3 desc
```

How to read it:

- `no_page_load` sessions were created server-side and never opened in a
  browser: link scanners, crawlers, our own probes. Not buyers.
- `page_loaded` with zero `confirmed` means people (or headless agents) saw
  the price and left. Join `checkout_line_items` → `prices` → `products` to
  count only ThumbGate sessions before calling it ThumbGate's conversion.
- Our own test walks create sessions too. Say how many you created.

## 3. npm downloads: remove release churn

```bash
curl -sS https://api.npmjs.org/versions/thumbgate/last-week | python3 -c '
import sys, json, statistics
d = json.load(sys.stdin)["downloads"]; t = sum(d.values()); top = max(d.values())
print("total", t, "versions", len(d), "median/version", statistics.median(d.values()), "top share", round(top / t, 3))'
```

Downloads spread thinly across many versions (median single digits, top
version a few percent) are mostly mirrors and caches pulling each release,
not installs. Report the spread, never the raw total alone. Note: npm has been
frozen at 1.93.0 since early December, so npm undercounts plugin installs.

## 4. Walk the purchase path (never pay)

Use Playwright with a named phone profile (`devices['iPhone 14']`). A plain
headless desktop browser is refused at the click-token step by design
(`scripts/checkout-human-gate.js`); that refusal is the bot guard working,
not a broken checkout. Confirm: `/checkout/pro` loads, "Pay $19/mo with
Stripe" reaches `checkout.stripe.com`, and the Stripe page shows the product
name and description that `buyer-copy-parity` expects. Stop at the card form.

## 5. Report

Lead with the answer in one line, then a table with one row per month and a
column per funnel step, labelled with the product scope. Add a receipt for
each number (query run id or command). Anything you could not attribute is
UNKNOWN, never zero.
