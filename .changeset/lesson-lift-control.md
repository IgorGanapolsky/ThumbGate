---
"thumbgate": patch
---

`thumbgate effect` and the dashboard now show lesson lift against a control: how often the same mistake came back with a lesson on it versus with only unrelated lessons or no lesson, with a 95% bootstrap interval, and "not enough data yet" below 10 thumbs-downs per side (idea from arXiv 2611.34751). Capture-path tags (`auto-capture-fallback`, `rest-fallback`) no longer count as a mistake class, which had inflated "repeat misses per 100".
