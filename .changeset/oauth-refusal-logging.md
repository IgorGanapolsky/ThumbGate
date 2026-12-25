---
"thumbgate": patch
---

The hosted connector now logs one line for each refused or accepted token request (grant type and reason only, never a token, key, code or email) and how many sessions came back after a restart, so a "sign in again" can be traced.
