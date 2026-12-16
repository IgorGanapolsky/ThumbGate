# Local embedding models for lesson retrieval (December 2026)

Question: does a newer small local model help ThumbGate find the right lesson for an agent's action, and does the product keep that gain?

## What runs today

- **Per-prompt and per-call hook lessons are ranked by words, not by a model.** The hook process is one-shot, so loading a model on every call would add ~0.3 s. `THUMBGATE_HOOK_DENSE_LESSONS=1` turns dense ranking on for the hook.
- **The model is used** by the async retrieval path (MCP `retrieve_lessons`/`recall`, dashboard chat, feedback vector store) when `@huggingface/transformers` is installed. It arrives as an optional dependency of `@lancedb/lancedb`. Without it, ThumbGate falls back to word matching and says so (`qualityTier: degraded`).
- Default model since PR #6478: `Xenova/bge-small-en-v1.5` (fp32, CLS pooling), with MiniLM as the fallback on CI and machines under 8 GB. That choice was measured on `config/evals/embedding-model-retrieval.json` (210 queries); see `docs/benchmarks/embedding-model-retrieval-2026-12-15.json`.
- Gemini or OpenAI-compatible embeddings are used only when you configure them.

## Eval sets

From `config/evals/` (shipped gate lessons, not real users' lessons):

| Set | Lessons | Queries | Use |
|---|---|---|---|
| `retrieval-ranking-golden-gates.json` | 92 | 94 | tuning |
| `retrieval-ranking-holdout-gates.json` | 92 | 60 | held out, reported below |
| `retrieval-ranking-golden.json` | 17 | 20 | smoke (every setup scores 19-20/20) |

Reproduce: `npm run eval:embeddings -- --model bge-small` (or `minilm`, `embeddinggemma2`, `embeddinggemma`, `qwen3`). `--save-dense-cache file.json` stores the dense orders so they can be re-scored on a machine without the weights (`--dense-cache file.json`).

## Model on its own (dense only), holdout set, 60 queries

Apple M5 Pro, Node 26, `@huggingface/transformers` 4.3.2, q8 weights, one run each, warm per-query latency.

| Model | Right lesson first | In top 5 | First download | Per query |
|---|---|---|---|---|
| all-MiniLM-L6-v2 (fallback) | 27 | 49 | 23 MB | 1 ms |
| gte-small | 30 | 50 | 33 MB | 2 ms |
| bge-small-en-v1.5 ¹ | 29 | 46 | 33 MB | 2 ms |
| bge-base-en-v1.5 ¹ | 30 | 49 | 113 MB | 4 ms |
| nomic-embed-text-v1.5 | 24 | 42 | 145 MB | 4 ms |
| **EmbeddingGemma 1 (300M)** | 34 | **54** | 326 MB | 37 ms |
| EmbeddingGemma 2 (text model) | not yet measured | | ~346 MB | |
| **Qwen3-Embedding 0.6B** | **37** | 53 | 604 MB | 23 ms |

¹ run with mean pooling; their makers use CLS pooling, so these two may be slightly understated.

## The merge was throwing the model's gain away

The hybrid ranker fuses word matching with the model's order. Before this change, a better model barely moved the final result, and even a perfect model order lost lessons:

Linux cloud container, fp32 weights whose sha256 matches the Hub (`all-MiniLM-L6-v2`, `Xenova/bge-small-en-v1.5`). "Words only" is the product without a model: word matching plus the free sparse lane (`noModel` in the eval output; `lexical` there is pure word matching, an ablation). The eval pins every lesson's timestamp so runs are repeatable.

| Setup | Holdout first (of 60) | Holdout top 5 | Tuning set first (of 94) | Tuning set top 5 |
|---|---|---|---|---|
| Words only (no model) | 23 | 44 | 51 | 74 |
| MiniLM alone | 26 | 50 | 55 | 80 |
| MiniLM + words, old merge | 24 | 43 | 48 | 73 |
| **MiniLM + words, new merge** | **28** | **52** | **59** | **83** |
| BGE-small alone (current default) | 25 | 44 | 59 | 73 |
| BGE-small + words, old merge | 26 | 42 | 52 | 72 |
| **BGE-small + words, new merge** | **28** | **44** | **56** | **77** |
| Perfect model order + words, old merge | 40 | 45 | | |
| **Perfect model order + words, new merge** | **60** | **60** | | |

On the 20-query smoke set the new merge scores 19/20 first with both models; with BGE-small one query (`para-lease`) drops out of the top 5 because the model's own order misses it and the merge now trusts the model more.

On these gate sets MiniLM + words is at least as good as BGE-small + words (top 5: 52 vs 44 on the holdout). PR #6478's larger 210-query set favoured BGE-small (+8 first hits per 100, CI above zero). The two sets disagree, so the default is left as #6478 set it; the next default change should be judged on both.

Changes in `scripts/pragmatic-hybrid-search.js`, used only when a real embedder supplies the order (the free sparse lane keeps the old weights):

- dense list weight 1.5 → 10
- RRF k 60 → 10, so the model's top hit stands out
- final blend unchanged (0.7 fusion, 0.3 BM25)

Weights were picked on the tuning set and then checked on the holdout set and the perfect-order test (`tests/embedding-upgrade.test.js`).

## Bigger models

- EmbeddingGemma 1 and Qwen3-Embedding 0.6B were better on their own on the Mac run (+7 to +10 first hits of 60 over MiniLM), at 14x to 26x the download and 20x to 37x the per-query time.
- PR #6478 measured EmbeddingGemma 2 (q4) on its 210-query set: about the same as BGE-small at ~250 ms per query and ~890 MB of memory, so it stays an opt-in profile (`embeddinggemma`).
- `npm run eval:embeddings -- --model qwen3` (or `embeddinggemma`, `embeddinggemma2`) measures them on the gate sets with their trained prefixes and pooling. The product path does not add those prefixes yet, so these presets are for the eval only.

## Changing models

Since PR #6478 the feedback vector store records which model, pooling and dtype wrote its vectors (`embedding-identity.json`) and re-embeds stored rows when they change, so vectors from two models are never compared. The lesson embedding cache already re-embeds when the provider or model changes.

## Limits

- Lessons are shipped gate rules, not real users' lessons. Queries are hand-written commands and paraphrases.
- One run per model; latency is warm, on one machine.
- Hybrid numbers skip query rewriting and the exact-match shortcut of the live path.
