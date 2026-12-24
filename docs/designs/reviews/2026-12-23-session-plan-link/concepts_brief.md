# Brief: a paid plan belongs to an account through its key

Written without a live interview (autonomous run); answers come from the repository and the request.

- **Goal:** one rule for what opens a paid plan's data after Google or Apple sign-in, the same on the dashboard, the Claude connector and linked machines.
- **Who:** a buyer who pays and signs in. A person who signs in and never bought anything.
- **Facts used:** sign-in proves an email address. The email on a receipt is whatever was typed at the payment page. The key is shown on the page after payment and mailed once.
- **Must hold:** a buyer still reaches the plan's data; no new customer email; keys, the CLI and key-only dashboards work as before; no Stripe setting changes.
- **Assumptions:** the Stripe account has no active outside subscriber or trial on 2026-12-23, so no buyer has to repeat a step on release day.
- A first version of this design also linked an account to a key when the payment was started from a signed-in browser. Review rejected it (starting a payment does not show who pays or who receives the key), and this version drops it.
- A prototype with tests existed on a local branch while this was written; the design was still open to change.
