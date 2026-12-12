---
"thumbgate": patch
---

`self-update`, the update-available box and the doctor advice now go through `thumbgate update` (GitHub release channel, or the plugin marketplace for plugin installs) instead of npm, which is frozen at 1.93.0 and would have put an older build over a newer one.
