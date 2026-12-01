---
"thumbgate": patch
---

Gate checks now scan long Bash commands in linear time. Several regexes in the gates engine and the delete-equivalence check could slow down on crafted input (CodeQL js/polynomial-redos); they are rewritten with the same results. Adds `scripts/shell-text-scan.js` to the package (bundle 770 -> 771 files).
