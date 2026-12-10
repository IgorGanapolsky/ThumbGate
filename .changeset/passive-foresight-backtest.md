---
"thumbgate": patch
---

Add `thumbgate foresight --eval`: a walk-forward backtest of foresight on a project's own stored sessions. It reports how often a repeated mistake was flagged before it recurred, against thumbs-only and plain-frequency baselines, with 95% intervals only when there is enough history (20+ sessions, 30+ repeats). It measures flagged-before-recurrence, not fewer mistakes.
