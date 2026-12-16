---
'thumbgate': patch
---

Secret detection no longer blocks config lines that only reference a secret (a secret-store path or ARN, an OAuth client id); real credential values still block.
