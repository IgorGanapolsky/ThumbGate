---
"thumbgate": patch
---

Lesson retrieval gains a free sparse-semantic lane (concept-folded words plus character 4-grams, TF-IDF cosine) that runs when no embedder is configured, so paraphrased actions reach the lessons they should. On a new 92-lesson gate benchmark, held-out MRR rises from 0.343 to 0.542 and Recall@10 from 0.417 to 0.750. Set THUMBGATE_SPARSE_SEMANTIC=0 to turn it off.
