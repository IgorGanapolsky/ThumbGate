---
"thumbgate": minor
---

`thumbgate rule-audit` now sends big rule sets as several small requests (`--chunk-tokens`, default 8k), streamed, with a capped output (`--max-tokens`, default 17k) and low reasoning effort on SubQ, then merges the findings; one failed request no longer loses the rest. `--config-gates` adds the gates shipped in config/gates. A weekly workflow audits the shipped gates and files findings for a human check.
