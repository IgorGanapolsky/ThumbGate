---
"thumbgate": minor
---

Lesson retrieval: the hybrid merge no longer throws away the embedding model's gain. On the 60-query holdout gate set, MiniLM + word matching now finds the right lesson in the top 5 for 51 queries (was 43), BGE-small + word matching finds it first 28 times (was 26), and a perfect model order now survives the merge 60 of 60 (was 40). `npm run eval:embeddings` reproduces the numbers in docs/benchmarks/embedding-models-2026-12.md and can score EmbeddingGemma 1/2 and Qwen3-Embedding with their trained prefixes.
