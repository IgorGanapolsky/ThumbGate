# Claude Cookbook adoptions
Version: v1.0.0 — 2026-12-20

Source scanned 2026-12-20: https://platform.claude.com/cookbook (full index).

## Implemented (top 2)

1. **Content policy enforcement with Claude** (Aug 2026) →
   `scripts/cookbook-policy-engine.js`. Written policy compiles to
   deterministic, hashed JSON rules; typed fields are extracted from the
   tool call; the verdict (deny > warn > allow) carries matched rule ids,
   reasons, and quoted evidence. No model call — fits the PreToolUse
   latency budget (p95 750ms) and the $0 rule. Lessons become rules;
   rules decide; evidence is auditable.
2. **Batch processing with Message Batches API** (Oct 2024) →
   `scripts/cookbook-message-batch.js`. Offline classify/triage/eval/
   synthetic work at 50% cost. Builder rejects hot-path and irreversible
   task kinds, duplicate `custom_id`s, and >10,000-request batches;
   results parser retries only `errored`, never blind-retries
   `expired`/`canceled`. No network call in the module — dry-run is $0.

## Rejected, why

| Recipe | Why not |
|---|---|
| Prompt caching / speculative caching | Already shipped: `cache_control` in `scripts/llm-client.js` + routing policy cache tiers |
| Citations | Already shipped Dec 20: hallucination guardrails (Verified requires citation or retract) |
| Contextual retrieval / RAG / Pinecone / MongoDB RAG | Lesson retrieval + reranker already exist; new embedding/vector spend violates $0 |
| Tool search, programmatic tool calling | Hosted code-execution surface; conflicts with directory policy limits on hooks/tools |
| Managed Agents recipes (review, SRE, memory, budgets) | Paid hosted sessions; claude-code-action + local lanes already cover review at existing cost |
| Building evals / tool evaluation / synthetic data | Eval corpus + develop-tests criteria shipped Dec 20; synthetic generation rides the batch module above |
| Moderation filter | Superseded by deterministic policy engine (recipe 1) — auditable, no model in hot path |
| Vision, SQL, finance, voice, frontend aesthetics | Not ThumbGate's surface |
| Orchestrator/Haiku sub-agent, evaluator-optimizer | Already the routing matrix: Haiku triage → Sonnet draft/review → Opus irreversible, proposer ≠ approver |
