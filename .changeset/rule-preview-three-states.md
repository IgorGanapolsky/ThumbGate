---
"thumbgate": patch
---

`thumbgate rule-preview` now reports a status of verified, not_verified or inconclusive, and `--check` exits 2 unless the status is verified so CI can gate on it. An empty history or calls the audit trail cut short count as inconclusive, never as a pass. Idea taken from AWS Greenlight's three-state policy checks (InfoQ, Dec 2026).
