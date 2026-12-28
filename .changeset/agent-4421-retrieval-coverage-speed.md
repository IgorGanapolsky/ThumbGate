---
"thumbgate": patch
---

Speed up `rankBySparseSemantic` (`scripts/lesson-sparse-semantic.js`), `pragmaticHybridSearch` (`scripts/pragmatic-hybrid-search.js`), and `selectRetrievalMemories` (`scripts/lesson-retrieval.js`) by skipping zero-dot document norm loops, deferring `attributeBoost`, and caching sanitizer/scope imports so `tests/lesson-retrieval-recency-window.test.js` completes comfortably under the 250 ms/call ceiling in `CI coverage lane` (`AGENT-4421`).
