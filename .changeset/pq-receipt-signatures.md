---
"thumbgate": minor
---

Opt-in post-quantum receipt signatures. `thumbgate receipts keygen --pq [ml-dsa-44|ml-dsa-65|ml-dsa-87]` adds an ML-DSA (NIST FIPS 204) key; every new receipt is then signed with ML-DSA as well as Ed25519 (hybrid), so a receipt stays checkable if either algorithm falls. Check with `thumbgate receipts verify --pq-pubkey <public.pem> [--require-signed]`. Needs Node 24.6+ with OpenSSL 3.5 and uses only `node:crypto`; older Node says so instead of signing. Older ThumbGate versions report ML-DSA-signed entries as edited, so auditors should check with this version or newer.
