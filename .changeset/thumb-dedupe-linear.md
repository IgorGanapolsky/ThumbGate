---
"thumbgate": patch
---

Fix a hang on large feedback logs: the thumb de-duplicator compared every row to every earlier row inside a ten-minute window, which went quadratic on bursts and froze the dashboard and lesson search on a 68 MB log. It now scans at most the 32 most recent candidates per row.
