---
"thumbgate": minor
---

Opt-in warm gate-check daemon: set `THUMBGATE_GATE_DAEMON=1` and each PreToolUse hook hands its call to one long-lived process instead of loading the gate engine from scratch (Linux, Node 22: 141 ms to 55 ms p50 per tool call). Each call is evaluated with that hook's own env and cwd; a missing or broken daemon falls back to the cold path, so it can cost speed but never a verdict. `npm run gate:diff -- --against=daemon` replays the verdict corpus through it and requires byte-identical output.
