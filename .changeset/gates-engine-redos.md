---
"thumbgate": patch
---

Gate checks scan long Bash commands faster. Regexes in the gates engine (protected-branch push, task-scope quieting, notes-only heredocs, shell assignments, curl HEAD checks, jq edits of Claude settings) and in the delete-equivalence check could slow down on crafted input (CodeQL js/polynomial-redos); they are rewritten to run in linear time with the same results, except that a prefix word starting with `=` before `git push` and a Python call with an empty first argument are no longer read as a push or a delete (bash and Python would not run them that way). The review-threads checkpoint regex is unchanged for now. Adds `scripts/shell-text-scan.js` to the package (770 -> 771 files).
