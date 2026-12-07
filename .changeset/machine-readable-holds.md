---
"thumbgate": minor
---

Every refusal ends with one `thumbgate-hold:` JSON line (reason, matched text, whether the agent can clear it, safe next step, human approve line). `thumbgate holds --json` lists held steps and `thumbgate holds wait <id>` marks one waiting so the agent finishes other work.
