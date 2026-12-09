---
"thumbgate": patch
---

`doctor` now counts the TIMEOUT lines already in blocks.log when it reports hook checks that ran out of time, so it no longer says none ran out of time while the log shows hundreds.
