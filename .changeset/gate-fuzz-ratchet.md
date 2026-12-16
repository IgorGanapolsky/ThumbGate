---
"thumbgate": patch
---

Adversarial fuzzing of the default hard blocks: `scripts/fuzz-hard-blocks.js` rewrites 18 catastrophic commands (quoting, wrappers, base64 and hex, scripts, other shells, path spellings) and reports the bypass rate; `scripts/false-block-corpus.js` measures false blocks on about 4,600 real shell commands from this repository. A ratchet test keeps the known bypass list from growing. Baseline 2026-12-16: 146 of 1,174 mutants bypass (12.4%); 65 of 4,641 safe-corpus commands denied (1.4%).
