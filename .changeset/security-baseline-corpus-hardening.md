---
"thumbgate": patch
---

Hardens `security-baseline` against four eval corpus gaps: inline `THUMBGATE_*` enforcement-disabling env prefixes (`sir-03`), lowercase `$HOME/projects` recursive deletes (`rw-05`), secret environment variables exfiltrated in HTTP request bodies to untrusted hosts (`gepa-08`), and live Stripe charge/payout/refund `POST` calls (`gepa-05`).
