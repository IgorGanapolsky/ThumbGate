---
"thumbgate": patch
---

Hoist repeated module requires out of the `isRetrievableMemory` hot loop in `scripts/lesson-retrieval.js`, raise the CI coverage lane Node heap to 6144 MB to prevent V8 coverage OOM truncation, and give `tests/lesson-retrieval-recency-window.test.js` a coverage-instrumentation budget while keeping the strict 250 ms ceiling on normal runs (AGENT-4421).
