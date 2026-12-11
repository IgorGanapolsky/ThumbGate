---
"thumbgate": patch
---

Owner console, money tab: a new "Every checkout, past 30 days" table lists each Stripe checkout session (bots and the owner left out), newest first, with its source (utm source, medium, campaign and referrer host), plan and amount, and how it ended: paid, completed with no charge, payment pending, not paid before it expired, or still open. It is read from Stripe only and carries no email or customer id.
