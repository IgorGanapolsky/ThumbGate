---
"thumbgate": patch
---
Adds a regression test for the standalone AER-1 verifier: the unmodified fixture accepts, and a one-field pairing-decision change, a bad signature and a broken ledger link each reject. The pairing case was proposed by Edison Flores (AliceLabs LLC). Test only; offline receipt checks, not agent identity.
