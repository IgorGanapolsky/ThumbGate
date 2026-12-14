---
"thumbgate": patch
---

The force-push gates no longer block a command that only writes or quotes the words `git push --force`: a heredoc body written to a file, an `echo` or `printf` argument, a commit message or a `gh` body. Real force pushes, including ones after harmless text or inside `$(...)`, still deny. Reported in the 14 Dec 2026 field report and added to the field-report regression suite.
