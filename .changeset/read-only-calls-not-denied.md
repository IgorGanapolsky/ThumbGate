---
"thumbgate": patch
---

Gates: a help screen (`claude plugin install --help`) or a plain read (`wc -c`, `ls`) is no longer denied by stateful-helper-script-bypass or memory-high-risk-default-deny. A redirect, chain or substitution still reaches the gates.
