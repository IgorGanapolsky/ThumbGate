---
"thumbgate": patch
---

Self-protect lets a gate-file edit through when it only appends new, narrow warn-only checks (a new id, a pattern that does not match everything, nothing else in the file changed); removing, reordering, loosening a check, or adding a block or approval still needs approval. A warning no longer ends evaluation: a later hard block, a strict-mode block or approval, or a stronger memory-guard, sentinel or broker-receipt result still decides the call. Default hard blocks are evaluated before every other gate. Reading `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.defaults` or `.env.tpl` is no longer treated as secret access (sending any `.env*` file off the machine is still blocked), a `github_pat_` placeholder without digits is not flagged, prose like "token verification-required" is no longer redacted, and quoted JSON `"Authorization": "Bearer ..."` headers are.
