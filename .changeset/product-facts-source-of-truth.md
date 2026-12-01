---
"thumbgate": patch
---

One source of truth for product facts. `config/product-facts.json` holds the capability table (default and strict-mode verdicts, plan, status, version), the four standard terms (Warning, Denied, Strict mode, Advisory), runtimes, what Pro adds and what is not shipped; prices and free limits are read from the code. `scripts/product-facts.js --write` renders it into the homepage, pricing, guide (with matching FAQ JSON-LD), llm-context.md, llms.txt and README, and `--check` (tests/product-facts.test.js) fails when any copy drifts or a buyer page claims team sharing or cross-seat propagation, which are not shipped. The hero now makes one promise: "Turn Claude Code corrections into checks before the next command."
