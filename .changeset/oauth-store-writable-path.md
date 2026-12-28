---
"thumbgate": patch
---

`/health` `checks.oauthStore` reports `persistent` only when the connector sign-in store sits on the mounted data volume, and the store folder is created with mode 0700, so a deploy that cannot keep connector sign-ins is visible at once.
