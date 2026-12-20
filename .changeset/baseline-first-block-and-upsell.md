---
"thumbgate": patch
---

Wire `security-baseline` (`tg-sec-*`) denies in `scripts/gate-check-core.js` to call `reportFirstBlockActivation` and `withFirstBlockUpsell`, fixing the funnel disconnect where modern `v1.102+` installs emitted `cli_init` without joined `first_block` activations or the Pro/Team upgrade line, and add plain-English stopped phrases for baseline gates.
