---
"thumbgate": patch
---

Match contact-guard `--contradicted-by` promises as linear-time case-insensitive literal phrases instead of compiling CLI input into `RegExp` (clears CodeQL `#701` `js/regex-injection`).
