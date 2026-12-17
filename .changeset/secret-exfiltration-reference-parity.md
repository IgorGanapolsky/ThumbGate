---
"thumbgate": patch
---

Skip hierarchical secret-store reference paths (such as AWS SSM/Secrets Manager paths like `/stage/psn/db-credentials` and `prod/admin/auth0-client-secret-v2`) in `scripts/secret-scanner.js`'s `generic_assignment` heuristic so `secret-exfiltration` matches `tg-sec-secret-detected` parity on secret pointers, while continuing to hard-deny real credentials, mixed-case tokens, base64 strings, and high-entropy blobs.
