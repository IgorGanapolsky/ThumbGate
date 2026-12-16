---
"thumbgate": patch
---

The advisory risk score now says when it does not know. Isotonic calibration and split-conformal sets (alpha 0.1) are fitted on action types held out from training, and a trust check marks the score untrusted unless it beats the base rate on those held-out types by a 95% margin; untrusted, every advisory is "ask". Benchmarked logistic regression, LightGBM, XGBoost, structural command features and sentence embeddings on the same iid, novel and new time splits (874 real rows): none beats a constant on unseen action types, so no new model shipped. Rules still decide every block. `npm run eval:risk:gate` runs in pre-push.
