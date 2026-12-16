---
"thumbgate": patch
---

Embeddings: the default local model is now Xenova/bge-small-en-v1.5 (fp32, CLS pooling). It beat Xenova/all-MiniLM-L6-v2 on a 430-lesson, 210-query retrieval eval with bootstrap 95% CIs above zero for hit@1 and MRR, at about 350 MB peak RSS. MiniLM stays as the low-memory (CI or under 8 GB RAM) profile and as the fallback when the default fails to load, with a clear log line. The LanceDB feedback table now records the model and dimension that produced its vectors and re-embeds stored rows on a mismatch, so vectors from two models are never compared. The EmbeddingGemma doc now describes what the code does and includes the benchmark, including where EmbeddingGemma did not win.
