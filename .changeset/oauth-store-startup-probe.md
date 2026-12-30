---
"thumbgate": patch
---

The server now tries to save its connector sign-in store when it starts and logs an `oauth_store_unwritable` error with the error code if it cannot, so a folder the server cannot write is seen at deploy time instead of when sign-ins vanish.
