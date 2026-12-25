---
"thumbgate": patch
---

Secret guard: an inline interpreter heredoc that only writes files no longer counts as exfiltration because the text it writes mentions curl, a token URL and a secret-named variable. `curl` or `wget` in the body now counts only when the code can run it (a process call); direct requests are caught as before.
