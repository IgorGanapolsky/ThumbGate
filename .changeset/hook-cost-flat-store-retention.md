---
"thumbgate": minor
---

Hook checks no longer slow down as ~/.thumbgate grows: they read only the end of each log, the learned policy retrains on a bounded window, and a gate's own condition is checked before an executable is hashed. New `thumbgate compact` archives the old part of oversized logs (nothing is deleted) and runs in the background once a store passes 256 MiB. `thumbgate doctor` and `feedback_stats` now show how many hook checks ran out of time and were allowed.
