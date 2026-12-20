# Model routing — cost / intelligence (2026-12-20)
Source: Anthropic optimizing-for-cost-and-intelligence. Free wins first, tradeoffs second. Measure cost per completed task, not per token.
| Task | Model | Effort | Cache | Batch | Guardrail |
|---|---|---|---|---|---|
| classify/triage (checkable, high volume) | Haiku 5.5 | low | 5m | yes, 50% off | maxTurns 3-5 |
| draft/code (verifiable) | Sonnet 5.5 | low, re-run failures high | 5m | no | maxTurns 10 |
| review/critic | Sonnet 5.5 | high | 1h (human gaps) | no | proposer != approver |
| irreversible/high-cost | Opus 5.5 | high | 1h | no | human approval, spend-limit backstop |
Rules: cache repeated context (target >=84% cache-read), trim tokens, per-request text after last breakpoint, batch anything that can wait 24h, session budgets on agent loops, test model upgrades on own evals before switching.
Code: scripts/model-routing-policy.js route(kind).
