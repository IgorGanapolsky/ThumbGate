---
"thumbgate": patch
---

Add a repository-only Jev advisory experiment in `scripts/jev-ltsafe.js`. Run `status` offline. For nonprivate inputs, `eval --send` and `benchmark --send` opt in to paid TypeSafe requests with a request cap and an estimated input budget. Use `--us-only` to require the US endpoint. The npm package and installed hooks do not include this experiment.
