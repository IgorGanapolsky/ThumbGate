---
"thumbgate": patch
---

`thumbgate recap` now shows rule stability: for each gate, whether it held or was overridden across the last 5 sessions it fired in, labelled stable, mostly-stable, noisy or too-early, so you can see a rule is steady before promoting a warn to a hold. Reporting only; no gate behavior changes.
