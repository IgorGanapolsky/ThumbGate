---
'thumbgate': minor
---
Add `thumbgate crypto-inventory --enable`, an off-by-default, report-only scan for quantum-vulnerable crypto (RSA, ECDSA, ECDH, hard-coded primes and curves, TLS pinning lists). One line per finding with file, primitive, risk and post-quantum replacement; findings land in the same audit trail as gate decisions.
