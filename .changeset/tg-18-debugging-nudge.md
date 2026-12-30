---
"thumbgate": patch
---

Add TG-18 systematic-debugging nudge to `scripts/three-strikes-gate.js`: after 2 failed edit-then-test fix attempts on the same failing command, hold the next edit until post-hold assistant output states an explicit root cause or the command passes.
