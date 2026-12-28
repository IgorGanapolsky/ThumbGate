---
"thumbgate": patch
---

The hosted billing summary reads each ledger once per summary instead of up to four times, which cut its local time by about 40% on a large local test ledger. Nothing is kept between summaries, so a new payment shows in the next one, and no number changes. Set THUMBGATE_SUMMARY_SHARED_READ=0 to go back to the old reads.
