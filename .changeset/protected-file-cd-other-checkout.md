---
"thumbgate": patch
---

Protected-file gate: a command that starts with `cd` into another checkout and then runs `git add .gitignore` or `git add README.md` now gets the same verdict as running it without the `cd`. Before this fix, the file was read as a path inside the current repo, so the protected-file check missed it.
