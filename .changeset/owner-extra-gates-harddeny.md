---
"thumbgate": patch
---

A gate in the owner's own extra-gates file (`~/.config/thumbgate/extra-gates.json` or `THUMBGATE_EXTRA_GATES`) with `"action": "block"` and `"hardDeny": true` now refuses the call, the same as a block earned from the owner's thumbs-down. Gates in that file without `hardDeny` still only warn, as before.

A `hardDeny` owner gate is now checked before the built-in warn gates, so a command that also matches a warning (for example `open -a "Google Chrome" <url>` and `deny-network-egress`) is still refused.
