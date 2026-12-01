---
"thumbgate": patch
---

`feedback_stats` computes one trend and every field follows it: it no longer reports trend "improving" beside a "DECLINING trend in last 20 signals" recommendation. Once there are 10 or more older signals, the last 20 against lifetime sets the trend; before that, 7 days against 30. The payload says which in `trendBasis` and splits hand-given thumbs from scraped ones in `origin`.
