---
"thumbgate": patch
---

Guard `ship-gate` merges against PRs converted to draft, closed, retargeted, held, or reviewed with changes requested after policy evaluation (`converted_to_draft` trigger + fail-closed `ship-policy.js pre-merge-check`).
