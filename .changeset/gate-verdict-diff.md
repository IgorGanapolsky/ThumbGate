---
"thumbgate": patch
---

Add `npm run bench:hooks` (gate-check latency: Node floor, cold process, warm process) and `npm run gate:diff`, a differential check that replays a corpus of tool calls through a cold process per call and through one warm process and requires byte-identical verdicts, grouping any mismatch by a text-free fingerprint.
