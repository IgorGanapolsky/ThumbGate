---
name: embeddinggemma-multimodal-firewall
description: "Local embedding model facts for ThumbGate: the default is Xenova/bge-small-en-v1.5 with MiniLM as fallback, embeddings serve lesson retrieval only, and the measured comparison against EmbeddingGemma 2 and other small models."
---

# Local embeddings (formerly "EmbeddingGemma 2 Multimodal Firewall")

Facts, checked against the code on 2026-12-16:

1. The default local embedding model is `Xenova/bge-small-en-v1.5` (fp32, CLS pooling), loaded lazily through transformers.js (`scripts/local-model-profile.js`). `Xenova/all-MiniLM-L6-v2` is the low-memory profile and the fallback when the default fails to load.
2. Embeddings are used to retrieve similar lessons and feedback. Blocking is deterministic and pattern-based.
3. `scripts/embeddinggemma-adapter.js` does not load EmbeddingGemma 2. It builds a hashed token vector, and it is not part of the PreToolUse hook.
4. Stored lesson and feedback vectors record the model and dimension that made them and are re-embedded when either changes, so vector spaces never mix.

Measured on ThumbGate's retrieval eval (430 lessons, 210 queries, paired bootstrap 95% CIs): BGE-small hit@1 0.490 against MiniLM 0.410 (+0.081, CI [0.014, 0.148]) and MRR 0.835 against 0.761 (+0.073, CI [0.027, 0.119]), at about 350 MB peak RSS. EmbeddingGemma 2 did not pass the 1 GB and 100 ms bar. Full table: [docs/agents/embeddinggemma-multimodal-firewall.md](../../docs/agents/embeddinggemma-multimodal-firewall.md).

```bash
node scripts/eval-embedding-models.mjs Xenova/bge-small-en-v1.5 fp32 cls - -
node scripts/eval-embedding-bootstrap.js <resultsDir>
node --test tests/embedding-default.test.js
```
