---
"thumbgate": patch
---

Harmless read-only checks are no longer denied through an unrelated lesson. A plain `curl` GET (a sign-in check) and read-named npm scripts (`stats`, `status`, `doctor`, `test`) are not treated as high-risk, and ordinary hyphenated words such as "sign-in" or "read-only" no longer match a lesson on their own: they need a second shared word, like any other plain word.
