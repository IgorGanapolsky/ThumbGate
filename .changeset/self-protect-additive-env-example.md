---
"thumbgate": patch
---

Self-protect lets a gate-file edit through when it only appends new checks (block, warn or approve, new id, nothing else changed); removing, reordering or loosening a check still needs approval. Default hard blocks are now evaluated before every other gate, so a new check cannot stand in front of one. The secret guard no longer treats `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.defaults` or `.env.tpl` as secrets, a `github_pat_` placeholder without digits is not flagged, and prose like "token verification-required" is no longer redacted.
