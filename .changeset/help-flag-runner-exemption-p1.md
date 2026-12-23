---
"thumbgate": patch
---

Tighten standalone help-flag exemption in `scripts/gates-engine.js` so `npm run` / package-runner invocations and `--` forwarded arguments still go through stateful helper-bypass and memory gates.
