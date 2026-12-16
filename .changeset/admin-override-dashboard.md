---
"thumbgate": minor
---

Admin override page: `thumbgate dashboard --open` opens a local page in the browser where only the person can allow one exact blocked command once, disable a rule, remove a learned rule, or release holds. The one-time link goes to the browser and is never printed, and actions need a typed APPROVE. Block and hold messages now tell the agent to run `thumbgate dashboard --open` and ask the person to approve in the browser.
