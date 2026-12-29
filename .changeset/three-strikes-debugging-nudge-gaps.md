---
"thumbgate": patch
---

Reject uncertain root-cause disclaimers (unknown, unclear, or not yet found) in `three-strikes-gate.js` so they cannot lift a debugging-nudge edit hold, and refuse to treat zero exits from piped commands as passing runs unless `pipefail` is set before every unquoted pipe.
