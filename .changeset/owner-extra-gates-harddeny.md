---
"thumbgate": patch
---

A gate in the owner's own extra-gates file (`~/.config/thumbgate/extra-gates.json` or `THUMBGATE_EXTRA_GATES`) with `"action": "block"` and `"hardDeny": true` now refuses the call, the same as a block earned from the owner's thumbs-down. Gates in that file without `hardDeny` still only warn, as before.
