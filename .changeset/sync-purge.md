---
'thumbgate': patch
---

Hosted dashboard sync: `thumbgate sync purge` removes every row this account's devices pushed to the hosted dashboard, so a sync that took in the wrong rows can be undone and re-sent clean. Local logs are never touched.
