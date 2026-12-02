---
"thumbgate": minor
---

Critical mistakes block at the first thumbs-down. A directly recorded command whose own key is in a critical class (force push, `rm -rf`, `git reset --hard`, `npm publish`, secret reads, SQL drops, money moves; `config/risk-tolerance.json`) now becomes a blocking check at once instead of after three thumbs-downs. High and moderate commands keep the repeat rule. A noisy backtest still demotes it; overrides are audited but do not end it. An owned acceptance for `command:<key>` or `THUMBGATE_SEVERITY_BLOCK=0` releases it, and it lapses 30 days after the last qualifying thumbs-down.
