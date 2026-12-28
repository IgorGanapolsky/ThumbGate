---
"thumbgate": patch
---

The security baseline now allows only exact read forms of `git config` on persistence keys such as core.hooksPath. Git accepts any unambiguous shortening of a long option (`--unset-a` is `--unset-all`), so the earlier list of write flags let that form through. Every other flag, shortened or not, stays blocked, and the plain reads still pass.
