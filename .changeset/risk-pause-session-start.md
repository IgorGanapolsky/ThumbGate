---
"thumbgate": minor
---

`thumbgate session-start` now tells the agent which mistake classes are over the declared risk tolerance with no blocking check, and to stop autonomous work in them until a check or an owned acceptance exists. Turn it off with `THUMBGATE_RISK_PAUSE=0`.
