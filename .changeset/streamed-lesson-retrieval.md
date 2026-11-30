---
"thumbgate": minor
---

Opt-in streamed lesson retrieval: `THUMBGATE_RETRIEVAL_SCAN=auto` (or `streamed`) reads the whole memory log in 1 MB blocks and keeps a bounded pool of the best older matches, so a strong lesson older than the newest 5,000 lines or 4 MB is no longer unreachable. Default stays the tail read. Measured on a 39.5 MB, 100,000-lesson log: about 130 ms with peak buffer about 1 MB.
