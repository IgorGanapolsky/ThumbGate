---
"thumbgate": patch
---

`npm run bench:hooks -- --receipt=<dir>` writes a hook-latency proof packet (the exact calls, first/p50/p95/max for every figure, SHA256SUMS), and `--verify=<dir>` re-checks it. Idea from the Axel Labs run receipts.
