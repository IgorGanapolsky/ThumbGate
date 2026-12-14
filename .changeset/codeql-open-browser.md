---
"thumbgate": patch
---

`thumbgate sync login` opens the sign-in page only for an http or https address and no longer goes through `cmd /c start` on Windows, so a crafted address cannot add a command. Clears a critical CodeQL command-line-injection alert.
