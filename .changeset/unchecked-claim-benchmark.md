---
"thumbgate": patch
---

New offline benchmark `node scripts/unchecked-claim-benchmark.js`: counts how many replies that state outside state without checking it get past the two Stop hooks, before (no gate) and after, on 25 labelled replies. First run: 13 unchecked claims, 2 get through, 1 false alarm out of 12 fine replies.
