---
"thumbgate": patch
---

Fix a label leak in the risk model's sequence features: a stored feedback row's own thumb was part of its reward history, so held-out scores were inflated. Held-out ROC-AUC on the current corpus is 0.64, not 0.89, and the model does not beat the majority baseline. The /evaluations page and ML-EVALUATION doc now say so.
