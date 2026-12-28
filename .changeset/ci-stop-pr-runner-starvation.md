---
"thumbgate": patch
---

Stop GitHub Actions PR runner starvation: run the redundant 28-minute `CI coverage lane` only on `main` pushes/dispatches (PRs already run all 3 sharded test suites + merged V8 `CI lcov`), and tighten the PR hygiene ceiling from `35/20` to `25/15`.
