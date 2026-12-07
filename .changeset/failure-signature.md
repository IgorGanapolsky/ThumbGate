---
"thumbgate": patch
---

Add `scripts/failure-signature.js`, a pure helper that turns a shell command into a stable signature (wrappers unwrapped, chains split, directories, numbers and hashes dropped, inline code fingerprinted, generic and diagnostic commands flagged) and `invokesProgram()`, which matches the program a command runs instead of any substring, so `cat ./deploy.sh` no longer looks like `bash ./deploy.sh`. Nothing calls it yet; later changes use it to learn from repeated failures.
