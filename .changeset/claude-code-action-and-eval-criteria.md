---
"thumbgate": patch
---

Wire `anthropics/claude-code-action` into `.github/workflows/claude-code-review.yml` with ThumbGate plugin dogfooding, ship a reusable `deploy/github-actions/claude-code-action-thumbgate.yml` template and guide, and add a deterministic 8-dimension evaluation suite (`scripts/eval-success-criteria.js`) implementing Anthropic's eval, cost/cache, latency, hallucination, consistency, jailbreak, and prompt-leak guardrails.
