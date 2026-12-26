---
"thumbgate": patch
---

New offline benchmark `node scripts/unchecked-claim-benchmark.js`: counts how many replies that state outside state without checking it get past the two Stop hooks, before (no gate) and after, on 25 labelled replies. First run: 13 unchecked claims, 3 get through with default settings (2 in strict mode), 1 false alarm out of 12 fine replies.
