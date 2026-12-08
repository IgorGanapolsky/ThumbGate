---
"thumbgate": minor
---

Team-shared rules. An owner on a Team plan or an operator-granted pilot creates a team (`thumbgate team create`), invites teammates with a single-use code, and shares learned rules (warn or deny) with `thumbgate team push --gate=<id>` or `--all`. Teammates' machines pull them into their own learned rules at session start or on any prompt, at most every 10 minutes, and edits and removals propagate. A rule that carries a secret is refused. Overrides of a team rule are reported, and the owner reads who added, changed, removed or overrode a rule with `thumbgate team audit` or at https://thumbgate.ai/team. Each team is isolated server-side and team tokens cannot touch the dashboard store.
