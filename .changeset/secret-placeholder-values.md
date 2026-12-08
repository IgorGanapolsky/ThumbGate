---
"thumbgate": patch
---

The secret scanner no longer blocks `name=not-a-real-value-here` style assignments: a lowercase value made of stand-in words (example, placeholder, dummy, redacted, changeme, or two of your/not/here/real/fake/sample) is documentation. Passphrases, random strings and mixed-case values are still blocked.
