---
'thumbgate': patch
---

The demo page now says what the shipped hooks do: a thumbs-down warns on the next try by default and refuses only with `THUMBGATE_THUMBS_DOWN_BLOCKS=1`. Checked by replaying the real hooks (default install: warning, command still runs; with the setting: deny).
