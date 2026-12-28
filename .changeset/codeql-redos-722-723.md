---
"thumbgate": patch
---

Replace polynomial regexes in `scripts/feedback-loop.js` (`nextTailToken`) with a strictly linear-time character scanner to resolve CodeQL alerts #722 and #723.
