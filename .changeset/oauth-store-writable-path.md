---
"thumbgate": patch
---

Hosted connector sign-ins now stay across a deploy when the data volume folder is not writable by the server: the OAuth store falls back to the feedback folder instead of failing every save silently. `/health` `checks.oauthStore` no longer carries counts.
