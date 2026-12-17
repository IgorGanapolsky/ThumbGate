---
"thumbgate": patch
---

Eliminate polynomial/cubic ReDoS backtracking in `secret-egress` and `app-store-review-withdraw` gate patterns (`config/gates/default.json`) by removing redundant `[\w./-]*` prefixes inside `(?=.*...)` lookaheads and anchoring both lookaheads to line starts `(?:^|\n)`, cutting 4KB unspaced command evaluation from >10s freeze to ~34ms while preserving single-line and multiline detection parity.
