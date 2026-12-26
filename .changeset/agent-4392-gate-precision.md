---
"thumbgate": patch
---

Allow single-command `git push --force-with-lease` on explicit non-protected feature branches while keeping protected and ambiguous targets (`main`, `master`, `develop`, `release`, `release/*`, `trunk`, `prod`, `production`, `HEAD`/`@`, refspec-less, compound, or obfuscated pushes) hard-denied, add a checked-in 52-command safe-vs-dangerous precision probe suite (`config/gate-precision-probes.json`, `scripts/gate-precision-probe.js`), and surface live false-positive and false-negative counts in `thumbgate doctor` (plus `thumbgate doctor --precision` and `--no-precision`).
