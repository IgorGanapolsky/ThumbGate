---
"thumbgate": minor
---

New `thumbgate brief "<task>"`: a pre-task packet with the lessons that fit the task and your pinned rules, so an agent reads what ThumbGate already knows before it starts. `thumbgate brief pin "<rule>" --must-match file:regex` pins a rule with a check against the code, and `thumbgate brief verify` exits 1 when a pin has drifted from the code. Read-only apart from the pins file, secrets redacted.
