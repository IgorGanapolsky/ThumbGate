---
"thumbgate": minor
---

Rules written up front: put rules in `.thumbgate/rules.json` (commit it to share with your team) or `~/.thumbgate/rules.json` before anything goes wrong. Each rule has a command pattern (or a plain-language description compiled to one), an action (block, ask or warn) and a reason the agent sees, and applies on the next hook call. Block and ask rules are never downgraded to a warning; warn rules never hide a built-in block. Hand edits cannot loosen a rule: the last approved version stays in force until the person accepts the change. A malformed rules file fails closed.
