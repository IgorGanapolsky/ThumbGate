---
'thumbgate': patch
---

The status line reads only the last 1 MB of the block log to stay fast, so its bypass rate could disagree with `thumbgate effect` (3 of 73 vs 10 of 740 on a 10 MB log). When it cut the log, the line now says "of recent N blocks".
