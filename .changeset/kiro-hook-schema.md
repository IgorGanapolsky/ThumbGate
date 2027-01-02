---
"thumbgate": patch
---

The Kiro hook file `thumbgate init --agent=kiro` writes now follows kiro.dev/docs/hooks: `timeout` and `enabled` sit on the hook entry, and the typed-thumbs hook uses the `UserPromptSubmit` trigger found in kiro-cli 3.14.0. Not yet tested in a live Kiro.
