---
"thumbgate": patch
---
CI: the `npm test` chain now runs as three parallel shards (`scripts/ci-test-shards.js`), with a parity check that every step runs in exactly one shard, so the suite lane finishes in about a third of the time. No product behavior changes.
